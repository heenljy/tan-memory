import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import * as engine from '../src/engine.js'
import { fakeHost } from './helpers.mjs'

const root=fileURLToPath(new URL('../',import.meta.url))
function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'tan-recovery-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  return {dir,host:fakeHost(engine,dir)}
}

test('kill a writer after replacing its new card and retry the original receipt',async t=>{
  const {dir,host}=fixture(t)
  const {id}=await host.call('memory_add',{text:'old label S88',scope:'项目'})
  const args={title:'C',body:'summary',scope:'项目',source_ids:[id]}
  const p=await host.call('memory_consolidate',{...args,action:'preview'})
  const request={...args,id:p.id,opId:p.opId,token:p.token,action:'commit'}
  const code=`
    import fs from 'node:fs'
    import path from 'node:path'
    import * as e from './src/engine.js'
    import {fakeHost} from './test/helpers.mjs'
    const [home,request]=process.argv.slice(1)
    const req=JSON.parse(request),host=fakeHost(e,home)
    const rename=fs.renameSync
    fs.renameSync=(a,b)=>{rename(a,b);if(b===path.join(home,'topics',req.id+'.md'))process.exit(77)}
    await host.call('memory_consolidate',req)
  `
  const child=spawnSync(process.execPath,['--input-type=module','-e',code,dir,JSON.stringify(request)],{cwd:root,encoding:'utf8'})
  assert.equal(child.status,77,child.stderr)
  assert.throws(()=>engine.listTopics(),/Retry/)
  engine.ensureStore()
  const result=await host.call('memory_consolidate',request)
  assert.equal(result.revision,1);assert.equal(engine.listTopics().length,1)
  assert.deepEqual(engine.readTopic(p.id).sources.map(r=>r.id),[id])
  assert.equal(engine.readEntries()[0].superseded_by,p.id)
})

test('review after external edit, two-card conflict and re-confirm both review exits',async t=>{
  const {dir,host}=fixture(t)
  const run=args=>host.call('memory_consolidate',args)
  const prep=async args=>{const p=await run({...args,action:'preview'});return {...args,id:p.id,opId:p.opId,token:p.token,action:'commit'}}
  const {id}=await host.call('memory_add',{text:'Unique12345',scope:'项目'})
  const req={scope:'项目',title:'card',body:'body',source_ids:[id]}
  const a=await prep({...req,id:'first'}),b=await prep({...req,id:'second'})
  await run(a);await assert.rejects(run(b),/Ineligible/)
  const file=path.join(dir,'memories.jsonl')
  fs.writeFileSync(file,fs.readFileSync(file,'utf8').replaceAll('Unique12345','UniqueABCDE'))
  const detail=await host.call('memory_get',{id:'first',sources:true})
  assert.equal(detail.provenance.status,'review');assert.equal(detail.provenance.history[0].text,'Unique12345')
  const rebound=await prep({...req,id:'first'})
  await run(rebound)
  const undo=await prep({id:'first',source_ids:[]})
  await run({...undo,action:'undo'})
  assert.equal(engine.readTopic('first').status,'review')
  assert.equal((await host.call('memory_stats')).visible_entries,1)
})

test('L1 compare-and-swap and both backup scopes preserve card history, projections and receipts',async t=>{
  const {dir,host}=fixture(t)
  let handle
  engine.mount({tools:{register(){}},systemPrompt:{section:()=>()=>{}},on(){},
    get:()=>({register(route){if(route.path==='/memory/api')handle=route.handler}}),effect:fn=>t.after(fn())},{http:true})
  async function api(method,url,body='',headers={}) {
    const req=Object.assign(Readable.from(body?[Buffer.from(body)]:[]),{method,url:'/memory/api/'+url,headers})
    let status,data
    await handle(req,{writeHead(s){status=s},end(value){data=JSON.parse(value)}})
    return {status,data}
  }
  const {fingerprint}= (await api('GET','state')).data
  assert.equal((await api('PUT','l1','first\n',{'if-match':fingerprint})).status,200)
  assert.equal((await api('PUT','l1','second',{'if-match':fingerprint})).status,409)
  assert.equal(fs.readFileSync(path.join(dir,'l1.md'),'utf8'),'first\n')
  const {id}=await host.call('memory_add',{text:'source',scope:'项目'})
  const input={id:'C',title:'card',scope:'项目',body:'source',source_ids:[id]}
  const p=await host.call('memory_consolidate',{action:'preview',...input})
  const commit={...input,action:'commit',token:p.token,opId:p.opId}
  const result=await host.call('memory_consolidate',commit)
  const deleted=await host.call('memory_add',{text:'trash item'})
  await host.call('memory_forget',{id:deleted.id})
  for (const scope of ['lite','full']) {
    const b=(await api('GET','export?scope='+scope)).data
    engine.updateEntries([{id,text:'edited'}])
    assert.equal((await api('POST','import',JSON.stringify(b))).status,200)
    assert.deepEqual(await host.call('memory_consolidate',commit),result)
    assert.equal(engine.readTopic('C').sources.length,1)
    assert.equal((await host.call('memory_restore',{id:deleted.id})).restored,true)
    await host.call('memory_forget',{id:deleted.id})
  }
})
