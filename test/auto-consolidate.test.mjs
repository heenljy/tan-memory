import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import * as engine from '../src/engine.js'
import { fakeHost } from './helpers.mjs'

function setup(t) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'tan-auto-'))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  const host=fakeHost(engine,home)
  const context={scope:'个人',project:'p',routes:['工作/出差交通']}
  const add=(text,opts={})=>host.call('memory_add',{...context,text,...opts})
  return {home,host,context,add,stats:()=>host.call('memory_stats')}
}
const travel=['出差优先选高铁。','出差优先选高铁，超过六小时可以坐飞机。','出差坐高铁时，优先选靠窗座位。']
test('普通新增归并互补事实；通过旧卡来源定位时长更正',async t=>{
  const {host,add,context,stats,home}=setup(t)
  const {id}=await add(travel[0])
  for (const text of travel.slice(1)) assert.equal((await add(text)).id,id)
  assert.equal((await stats()).visible_entries,1)
  const first=engine.readEntries().find(e=>e.id===id)
  assert.match(first.text,/出差优先选高铁.*超过六小时.*高铁时.*靠窗/)
  assert.equal(new Set(first.claims.flatMap(c=>c.evidence)).size,3)
  const detail=await host.call('memory_get',{id,sources:true})
  assert.deepEqual(detail.provenance.sources.map(s=>s.text),travel)
  const args={...context,id:'travel',source_ids:[id],title:'出差交通',body:first.text}
  const preview=await host.call('memory_consolidate',{...args,action:'preview'})
  await host.call('memory_consolidate',{...args,action:'commit',opId:preview.opId,token:preview.token})
  fs.writeFileSync(path.join(home,'topics.index.md'),'## 工作 · 测试\n\n- 出差交通\n  keywords: 出差, 高铁, 飞机\n  cards: travel\n')
  function inject(turn) {
    const agent={id:'travel-acceptance'}
    for(const fn of host.handlers.get('agent/inbox/claimed')) fn({agent,turn,message:{role:'user',content:[{type:'text',text:'出差坐高铁还是飞机'}]}})
    return host.sections.find(s=>s.name==='memory:route').text({agent})
  }
  assert.match(inject(1),/六小时/)
  const cardFile=path.join(home,'topics','travel.md')
  const raw=fs.readFileSync(cardFile,'utf8').replace(/^sources: (.+)$/m,(_,refs)=>
    'sources: '+JSON.stringify(JSON.parse(refs).map(({claims,...legacy})=>legacy)))
  fs.writeFileSync(cardFile,raw)
  const revision=engine.readTopic('travel').revision
  const correction='以后出差，超过八小时才考虑坐飞机'
  assert.equal((await add(correction)).id,id)
  const card=engine.readTopic('travel')
  assert.equal(card.revision,revision+1)
  assert.match(card.body,/八小时/)
  assert.match(card.body,/靠窗/)
  assert.doesNotMatch(card.body,/六小时/)
  assert.equal(card.sources[0].claims.length,3)
  assert.deepEqual(card.sources[0].claims.map(c=>c.id),first.claims.map(c=>c.id))
  assert.equal((await stats()).visible_entries,0)
  const search=await host.call('memory_search',{query:'七小时出差怎么走'})
  assert(search.results.some(r=>r.id==='travel' && r.text.includes('优先选高铁')))
  assert.doesNotMatch(JSON.stringify(search.results),/六小时/)
  assert.deepEqual(await add(correction),{id,stored:false})
  const exception=await add('这次七小时我想坐飞机')
  const general=await host.call('memory_recall',{query:'七小时出差怎么走'})
  assert(!general.entries.some(e=>e.id===exception.id))
  assert(general.cards.some(c=>c.id==='travel'))
  await add('以后出差，超过九小时才考虑坐飞机',{project:'other'})
  assert.equal(engine.readTopic('travel').revision,card.revision)
  assert(!host.sections.some(s=>s.name==='memory:consolidate'))
  const prompts=[inject(2),inject(3),inject(4)]
  assert(prompts.some(p=>p.includes('八小时')))
  assert.doesNotMatch(prompts.join('\n'),/六小时|收束提醒|已自动归并/)
})
test('归并后 24 不建卡，25 建卡；重新维护幂等',async t=>{
  const {context,stats}=setup(t)
  for(let i=0;i<30;i++)engine.appendEntry({...context,id:'rule'+i,text:'装备说明 '+(i%24),kind:'fact'})
  engine.runMaintenance(true)
  assert.equal((await stats()).visible_entries,24)
  assert.equal(engine.listTopics().length,0)
  engine.appendEntry({...context,id:'rule30',text:'装备说明 24',kind:'fact'})
  engine.runMaintenance(true)
  const [card]=engine.listTopics()
  assert.equal(card.sources.length,25)
  assert.equal((await stats()).visible_entries,0)
  engine.runMaintenance(true)
  assert.equal(engine.readTopic(card.id).revision,card.revision)
})
test('归并分批时先完成归并；恢复不得覆盖后来生效的更正',async t=>{
  const {context,stats,home}=setup(t)
  for(let i=0;i<38;i++)engine.appendEntry({...context,id:'item'+i,text:'服务设置 '+(i%24)})
  const one=engine.runMaintenance(true)
  assert(one.pending);assert.equal(engine.listTopics().length,0)
  engine.runMaintenance(true)
  assert.equal((await stats()).visible_entries,24)
  const [op,receipt]=JSON.parse(fs.readFileSync(path.join(home,'.consolidation-ops'))).find(([,r])=>r.request==='merge')
  engine.updateEntries([{id:receipt.result.id,text:'最新设置'}])
  assert.equal(engine.undoAutoOperation(op),false)
})

test('写入第 25 条即建卡；原始来源修改和显式取代更新同一卡',async t=>{
  const {add,host,stats,context}=setup(t)
  const {id}=await add(travel[0])
  await add(travel[1]);await add(travel[2])
  for(let i=0;i<24;i++) await add('票据编号 '+i)
  const card=engine.listTopics().find(c=>c.sources.some(r=>r.id===id))
  assert(card)
  const seat=engine.readEntries().find(e=>e.text===travel[2])
  engine.updateEntries([{id:seat.id,text:'出差坐高铁时，优先选过道座位。'}])
  const edited=engine.readTopic(card.id)
  assert.match(edited.body,/过道/);assert.doesNotMatch(edited.body,/靠窗/)
  const target='replacement'
  engine.appendEntry({...context,id:target,text:'出差交通规则改由行程负责人决定。'})
  await host.call('memory_consolidate',{action:'supersede',source_id:id,target_id:target})
  const revised=engine.readTopic(card.id)
  assert(revised.sources.some(s=>s.id===target));assert(!revised.sources.some(s=>s.id===id))
  assert.match(revised.body,/负责人/);assert.doesNotMatch(revised.body,/过道|六小时/)
  assert.equal((await stats()).visible_entries,0)
})

test('并行写入和中断重试均保留其他结论',async t=>{
  const {add,host,context,home}=setup(t)
  const {id}=await add(travel[0]);await add(travel[1]);await add(travel[2])
  const args={...context,id:'trip',title:'出差交通',body:engine.readEntries().find(e=>e.id===id).text,source_ids:[id]}
  const preview=await host.call('memory_consolidate',{...args,action:'preview'})
  await host.call('memory_consolidate',{...args,action:'commit',opId:preview.opId,token:preview.token})
  const cwd=fileURLToPath(new URL('../',import.meta.url))
  const program=[
    "import fs from 'node:fs';import path from 'node:path';import * as e from './src/engine.js';",
    "import {fakeHost} from './test/helpers.mjs';const [home,input,crash]=process.argv.slice(1);const h=fakeHost(e,home);",
    "if(crash){const rename=fs.renameSync;fs.renameSync=(a,b)=>{rename(a,b);if(b===path.join(home,'topics','trip.md'))process.exit(77)}}",
    "await h.call('memory_add',JSON.parse(input))"
  ].join('\n')
  const childArgs=text=>['--input-type=module','-e',program,home,JSON.stringify({...context,text})]
  const update=text=>new Promise((resolve,reject)=>{
    const c=spawn(process.execPath,childArgs(text),{cwd,stdio:'ignore'})
    c.once('error',reject);c.once('exit',code=>code===0 ? resolve() : reject(Error('writer exit '+code)))
  })
  await Promise.all([update('以后出差，超过八小时才考虑坐飞机'),update('以后出差坐高铁时，优先选过道座位')])
  let card=engine.readTopic('trip')
  assert.match(card.body,/八小时/);assert.match(card.body,/过道/);assert.doesNotMatch(card.body,/六小时|靠窗/)
  const text='以后出差，超过九小时才考虑坐飞机'
  const crashed=spawnSync(process.execPath,[...childArgs(text),'crash'],{cwd,encoding:'utf8'})
  assert.equal(crashed.status,77,crashed.stderr)
  engine.ensureStore()
  card=engine.readTopic('trip')
  assert.match(card.body,/九小时/);assert.match(card.body,/过道/);assert.doesNotMatch(card.body,/八小时/)
  assert.deepEqual(await add(text),{id,stored:false})
  assert.equal(engine.readTopic('trip').revision,card.revision)
})

test('一般事项可按属性归并，更正不跨越对象或条件',async t=>{
  const {add,host}=setup(t)
  const base={subject:'季度工作报告',aspect:'正文格式'}
  const {id}=await add('季度报告的正文保存为 Markdown',base)
  assert.equal((await add('引用采用脚注',{subject:base.subject,aspect:'引用'})).id,id)
  assert.equal((await add('正文统一保存为 PDF',{...base,change:'correction'})).id,id)
  const result=await host.call('memory_get',{id})
  assert.match(result.text,/PDF/);assert.match(result.text,/脚注/);assert.doesNotMatch(result.text,/Markdown/)
  assert.notEqual((await add('正文统一保存为 HTML',{subject:'月度报告',aspect:'正文格式',change:'correction'})).id,id)
})

test('已标注的数值、单位、否定和状态差异保留原始证据',async t=>{
  const {add,host}=setup(t)
  const fixtures=JSON.parse(fs.readFileSync(new URL('./fixtures/write-cases.json',import.meta.url),'utf8'))
  for (const [i,{before,after}] of fixtures.filter(f=>f.before).entries()) {
    const options={project:'spec'+i}
    const prefix='The module specification for verification sets the value to '
    const first=await add(prefix+before,options), second=await add(prefix+after,options)
    assert.notEqual(first.id,second.id);assert.equal(second.possible_duplicate.id,first.id)
    assert.deepEqual(await add(prefix+after,options),{id:second.id,stored:false})
    assert.equal((await host.call('memory_get',{id:first.id})).text,prefix+before)
  }
})
test('相同写入请求迟到重试不覆盖新版本；回执可还原独立合并',async t=>{
  const {add,home,host}=setup(t)
  const {id}=await add(travel[0]);await add(travel[1])
  const op=JSON.parse(fs.readFileSync(path.join(home,'.consolidation-ops'))).find(([,r])=>r.request==='merge')[0]
  assert(engine.undoAutoOperation(op))
  assert.equal((await host.call('memory_get',{id})).text,travel[0])
  assert.equal(engine.undoAutoOperation(op),false)
  engine.runMaintenance(true)
  const first=await add('以后出差，超过八小时才考虑坐飞机',{request_id:'turn8'})
  await add('以后出差，超过九小时才考虑坐飞机',{request_id:'turn9'})
  assert.deepEqual(await add('以后出差，超过八小时才考虑坐飞机',{request_id:'turn8'}),first)
  assert.match((await host.call('memory_get',{id})).text,/九小时/)
})
test('开关关闭仍隔离旧卡；恢复后自动补全，主动解除的卡不复活',async t=>{
  const {add,host,context,home}=setup(t)
  const {id}=await add('报销期限六天')
  const extra=await add('住宿需要发票')
  const args={...context,id:'policy',title:'报销',body:'报销期限六天。住宿需要发票',source_ids:[id,extra.id]}
  const p=await host.call('memory_consolidate',{...args,action:'preview'})
  await host.call('memory_consolidate',{...args,action:'commit',opId:p.opId,token:p.token})
  const cfg=path.join(home,'retrieval.json')
  fs.writeFileSync(cfg,JSON.stringify({autoConsolidate:{enabled:false}}))
  engine.updateEntries([{id,text:'报销期限八天'}])
  assert.equal(engine.readTopic('policy').status,'review')
  const result=await host.call('memory_search',{query:'报销期限'})
  assert(result.results.some(r=>r.text.includes('八天')))
  assert(!result.results.some(r=>r.text.includes('六天')))
  fs.writeFileSync(cfg,'{}')
  engine.runMaintenance(true)
  const card=engine.readTopic('policy')
  assert.match(card.body,/八天/);assert.match(card.body,/住宿需要发票/);assert.doesNotMatch(card.body,/六天/)
  const undo=await host.call('memory_consolidate',{id:'policy',action:'preview',source_ids:[]})
  await host.call('memory_consolidate',{id:'policy',action:'undo',source_ids:[],opId:undo.opId,token:undo.token})
  engine.runMaintenance(true)
  assert.equal(engine.readTopic('policy').status,'review')
})

