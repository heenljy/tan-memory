import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as engine from '../src/engine.js'
import {fakeHost} from './helpers.mjs'
import {bestMerge,mergePlan} from '../src/auto-consolidate.js'

function setup(t) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'tan-receipt-'))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  const host=fakeHost(engine,home)
  return {home, call:host.call,add:(text,extras)=>host.call('memory_add',{text,...extras})}
}
const fact=(id,text,extra)=>({id,text,scope:'项目',routes:['测试'],kind:'fact',...extra})

const cases=[
  ['cue-number','服务器温度 85 度','更正：服务器温度 95 度',/95 度/,/85 度/],
  ['cue-version','发布渠道：npm 最新 0.4.2','更正：发布渠道：npm 最新 0.5.0',/npm 最新 0\.5\.0/,/0\.4\.2/],
  ['cue-reword','发布渠道：npm 最新 0.4.2','更正：发布渠道最新为 0.5.0',/^发布渠道：npm 最新 0\.5\.0。$/,/0\.4\.2/],
  ['substring','决定取消合并复核界面','取消合并复核界面',/^决定取消合并复核界面。$/],
  ['aspect','出差偏好：坐高铁','出差偏好：住某连锁',/坐高铁.*住某连锁/,null,{aspect:'交通'},{aspect:'住宿'}],
  ['competing','导出格式默认：PDF','导出格式默认：PNG'],
  ['sides','某长期项目的定义：保存对话与记忆库','某长期项目第一步预算：一万元以内'],
  ['temporary','这次坐高铁去某地','这次坐飞机去另一地'],
  ['condition-action','超过 3 小时坐高铁','超过 3 小时住一晚'],
  ['too-long','决定取消合并复核界面'+'甲'.repeat(220),'取消合并复核界面'+'甲'.repeat(220)],
  ['cross-scope','决定取消合并复核界面','取消合并复核界面',null,null,{}, {scope:'个人'}],
  ['other-entity','发布渠道：npm 最新 0.4.2','更正：发布渠道最新为 0.5.0，pypi 也是'],
  ['negation','未决定取消合并复核界面','决定取消合并复核界面'],
  ['conditional-prefix','仅在离线时取消合并复核界面','取消合并复核界面'],
  ['qualified-amount','预算：一万元以内','更正：预算为二万元'],
  ['categorical-slot','发布渠道：npm 最新 stable','更正：发布渠道最新为 beta',/^发布渠道：npm 最新 beta。$/],
]
for (const [name,a,b,want,excluded,oldFields,newFields] of cases) test('rule '+name,()=>{
  const plan=mergePlan(fact('a',a,oldFields),fact('b',b,newFields))
  if (!want) return assert.equal(plan,undefined)
  assert.match(plan.text,want)
  if (excluded) assert.doesNotMatch(plan.text,excluded)
})

test('entity inheritance requires a unique claim, explicit entity resolves only its own rule',()=>{
  const npm=fact('npm','发布渠道：npm 最新 0.4.2'),pypi=fact('pypi','发布渠道：PyPI 最新 0.2.0')
  const implicit=fact('new','更正：发布渠道最新为 0.5.0')
  assert.equal(bestMerge([npm,pypi],implicit),undefined)
  assert.equal(bestMerge([fact('both',npm.text+'；'+pypi.text)],implicit),undefined)
  assert.equal(bestMerge([npm,fact('b','发布渠道：PyPI 稳定 0.1.0')],implicit),undefined)
  const update=bestMerge([npm,pypi],fact('new','更正：PyPI 最新为 0.5.0'))
  assert.equal(update.base.id,'pypi')
  assert.equal(update.plan.text,'发布渠道：PyPI 最新 0.5.0。')
})

test('undo_auto binds retries to the resolved receipt and rejects stale versions',async t=>{
  const {home,add,call}=setup(t)
  const {id}=await add('某同事风格：短句')
  await add('改为某同事风格：爱吐槽');await add('改为某同事风格：温和')
  const receipts=()=>JSON.parse(fs.readFileSync(path.join(home,'.consolidation-ops'),'utf8'))
  const merges=receipts().filter(([,r])=>r.request==='merge')
  assert.equal(merges.length,2)
  const undo=args=>call('memory_consolidate',{action:'undo_auto',...args})
  const request={id,request_id:'undo-latest'}
  const reply=await undo(request)
  assert.equal(reply.opId,merges[1][0])
  assert.equal((await call('memory_stats')).visible_entries,2)
  assert.deepEqual(await undo(request),reply)
  assert.deepEqual(await undo({opId:reply.opId}),reply)
  assert(!receipts().find(([op])=>op===merges[0][0])[1].undone)
  engine.updateEntries([{id,text:'某同事风格：编辑后'}])
  const before=fs.readFileSync(path.join(home,'memories.jsonl'),'utf8')
  await assert.rejects(undo({opId:merges[0][0]}),{statusCode:409})
  assert.equal(fs.readFileSync(path.join(home,'memories.jsonl'),'utf8'),before)
  const stale={id,request_id:'stale-undo'}
  const rejected=await undo(stale)
  assert.equal(rejected.undone,false)
  assert.equal((await add('改为某同事风格：友善')).id,id)
  assert.equal(receipts().filter(([,r])=>r.request==='merge').length,3)
  assert.deepEqual(await undo(stale),rejected)
  await assert.rejects(undo({...request,id:'different'}),{statusCode:409})
})

test('post-write refresh isolates partial failures and releases degraded card sources',async t=>{
  const {home,add,call}=setup(t)
  const cards=['broken','healthy','third']
  const ids=[]
  for (const id of cards) {
    const source=await add(id+' source',{routes:['测试/'+id]})
    ids.push(source.id)
    const req={id,title:id,scope:'个人',body:source.id,source_ids:[source.id],routes:['测试/'+id]}
    const plan=await call('memory_consolidate',{...req,action:'preview'})
    await call('memory_consolidate',{...req,action:'commit',opId:plan.opId,token:plan.token})
  }
  const names=cards.map(id=>path.join(home,'topics',id+'.md'))
  for (const [i,filename] of names.entries()) {
    const raw=fs.readFileSync(filename,'utf8').replace('auto_refresh_pending: false','auto_refresh_pending: true')
      .replace('status: active','status: review\nrefresh_at: 2026-12-0'+(i+1))
    fs.writeFileSync(filename,raw)
  }
  const originalBody=engine.readTopic('broken').body
  const read=fs.readFileSync.bind(fs), exists=fs.existsSync.bind(fs)
  let armed=false,hits=0
  t.mock.method(fs,'readFileSync',(name,...args)=>{
    if (name===names[0] && new Error().stack.includes('writeTopicLocked')) armed=true
    return read(name,...args)
  })
  // Index publication runs after the body, source projections and receipt were staged.
  t.mock.method(fs,'existsSync',name=>{
    if (armed && name===path.join(home,'topics.index.md')) { armed=false;hits++;throw Error('injected index failure') }
    return exists(name)
  })
  await add('无关事实')
  let stats=await call('memory_stats')
  assert.equal(stats.review_pending,2,'the failed card and the unattempted third card remain pending')
  assert.equal(stats.refresh_failures,1)
  assert.equal(engine.readTopic('healthy').status,'active')
  assert.equal(engine.readTopic('broken').body,originalBody)
  for(let i=0;i<3 && !stats.degraded_cards;i++) {
    engine.runMaintenance(true)
    stats=await call('memory_stats')
    if (hits && !stats.degraded_cards) {
      assert.equal(engine.readTopic('broken').body,originalBody)
      assert.equal(stats.refresh_failures,hits)
    }
  }
  assert.equal(hits,3)
  assert.equal(stats.degraded_cards,1);assert.equal(stats.refresh_failures,0);assert.equal(stats.review_pending,0)
  assert.equal(engine.readTopic('healthy').status,'active');assert.equal(engine.readTopic('third').status,'active')
  const bad=engine.readTopic('broken')
  assert.equal(bad.status,'review');assert.equal(bad.body,originalBody);assert.deepEqual(bad.sources,[])
  for(let i=0;i<25;i++)engine.appendEntry(fact('seed'+i,'独立费用编号 '+i,{scope:'个人',routes:['测试/broken']}))
  engine.runMaintenance(true)
  assert(!engine.readEntries().find(e=>e.id===ids[0]).superseded_by)
  assert.equal(engine.listTopics().filter(c=>c.sources.some(s=>s.id===ids[0])).length,0)
  const ledger=JSON.parse(read(path.join(home,'.consolidation-ops'),'utf8'))
  assert(!ledger.some(([op,r])=>op.startsWith('auto-') && r.result.id==='broken'))
})
