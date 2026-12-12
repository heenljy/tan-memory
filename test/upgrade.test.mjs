import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { loadEngine, fakeHost } from './helpers.mjs'

async function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'tan-upgrade-'))
  t.after(() => fs.rmSync(home,{recursive:true,force:true}))
  const engine = await loadEngine(home), host = fakeHost(engine,home)
  const run = args => host.call('memory_consolidate',args)
  async function prepare(args) {
    const {id,opId,token} = await run({...args,action:'preview'})
    return {...args,id,opId,token,action:'commit'}
  }
  return {home,engine,host,run,prepare}
}

test('disabled auto consolidation preserves review fallback, explicit replacement and stale previews', async t => {
  const {engine,host,run,prepare,home} = await setup(t)
  fs.writeFileSync(path.join(home,'retrieval.json'),JSON.stringify({autoConsolidate:{enabled:false}}))
  for (const id of ['A1','A2','A3','A4','A5','A6','A7','A8','U1','U2']) {
    engine.appendEntry({ id,text:'sensorcode'+id,scope:'项目',routes:['rack'],state:'active',kind:'fact' })
  }
  const ids = Array.from({length:8},(_,i) => 'A'+(i+1))
  const commit = await prepare({id:'C',title:'Rack',body:'Rack settings',scope:'项目',source_ids:ids})
  assert.deepEqual(await run(commit),await run(commit))
  async function visible(query) {
    const results=await Promise.all(['memory_search','memory_recall'].map(name=>host.call(name,{query,limit:20})))
    return [results[0].results.map(r=>r.id),[...results[1].entries,...results[1].cards].map(r=>r.id)]
  }
  for (const list of await visible('sensorcodeA1')) { assert(list.includes('C')); assert(!list.includes('A1')) }
  assert.equal((await host.call('memory_stats')).visible_entries,2)
  engine.updateEntries([{id:'A1',refs:11},{id:'A2',text:'sensorcodeA2'}])
  assert.equal(engine.readTopic('C').revision,1)
  engine.updateEntries([{id:'A1',text:'sensorcodeA1 corrected'}])
  assert.equal(engine.readTopic('C').status,'review')
  assert.equal(engine.readTopic('C').sources.length,7)
  assert.equal((await host.call('memory_stats')).visible_entries,10)
  for(const id of ids) for(const list of await visible('sensorcode'+id)) { assert(list.includes(id)); assert(!list.includes('C')) }
  const old = await prepare({id:'C',source_ids:ids})
  engine.appendEntry({id:'B',scope:'项目',routes:['rack'],text:'Updated sensor',kind:'fact'})
  await run({action:'supersede',source_id:'A8',target_id:'B'})
  await assert.rejects(run(old),/Ineligible|Stale/)
  assert.equal((await run({action:'migrate'})).rows.filter(r=>r.reason==='convert').length,0)
  await run(await prepare({id:'C',source_ids:ids.slice(1,-1)}))
  assert.equal((await host.call('memory_stats')).visible_entries,4)
  assert.equal(engine.readEntries().find(e=>e.id==='A8').superseded_by,'B')
  const result = await host.call('memory_get',{id:'C',sources:true})
  assert.equal(result.provenance.history.length,2)
  assert.equal(result.provenance.sources.length,6)
  engine.ensureStore()
  assert.equal(engine.readTopic('C').sources.length,6)
})

test('legacy card, fact, pending target, idempotent migration and explicit release',async t => {
  const {engine,run,prepare}=await setup(t)
  engine.writeTopic({id:'C',title:'Legacy',scope:'个人',body:'body'})
  for(const [id,target] of [['A','C'],['B','A'],['D','absent'],['E','absent']])
    engine.appendEntry({id,text:id,scope:'个人',superseded_by:target})
  assert.deepEqual((await run({action:'report'})).rows.map(r=>r.reason),['convert','fact','missing target','missing target'])
  await run({action:'migrate'})
  const revision=engine.readTopic('C').revision
  await run({action:'migrate'})
  assert.equal(revision,engine.readTopic('C').revision)
  await run({action:'release',source_id:'D',target_id:'absent'})
  await run(await prepare({id:'C',source_ids:['A','E'],legacy_target:'absent'}))
  const rows=new Map(engine.readEntries().map(e=>[e.id,e.superseded_by]))
  assert.deepEqual([...rows.values()],['C','A','','C'])
})

test('write admission, near correction, cross-project and hidden ID after restart',async t=>{
  const {host,run,prepare,engine}=await setup(t)
  const add=patch=>host.call('memory_add',{text:'The module temperature ceiling during final validation is 85°C.',project:'p',scope:'项目',routes:['A'],...patch})
  const first=await add({})
  assert.deepEqual(await add({}),{id:first.id,stored:false})
  const second=await add({text:'The module temperature ceiling during final validation is 95°C.'})
  assert(second.stored && second.possible_duplicate.id===first.id)
  for(const patch of [{scope:'个人'},{project:'q'},{routes:['B']}]) {
    const result=await add(patch); assert(result.stored); assert(!result.possible_duplicate)
  }
  await run(await prepare({id:'C',scope:'项目',project:'p',title:'Card',body:'Body',source_ids:[first.id]}))
  const again=await add({})
  assert.deepEqual(again,{stored:false,id:first.id})
  engine.ensureStore()
  assert.equal((await host.call('memory_get',{id:second.id})).text.includes('95°C'),true)
})

test('independent writers exact admission',async t=>{
  const {engine,home}=await setup(t)
  const cli=fileURLToPath(new URL('../bin/tan-memory.js',import.meta.url))
  const run=()=>new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[cli,'--home',home,'add','only one ID'],{stdio:['ignore','pipe','pipe']})
    let out='',err=''
    child.stdout.on('data',s=>out+=s); child.stderr.on('data',s=>err+=s)
    child.on('error',reject);child.on('close',c=>c?reject(Error(err)):resolve(JSON.parse(out)))
  })
  const rows=await Promise.all([run(),run(),run(),run()])
  assert.equal(new Set(rows.map(r=>r.id)).size,1)
  assert.equal(rows.filter(r=>r.stored).length,1)
  assert.equal(engine.readEntries()[0].refs,3)
})

test('projection repair preserves review, fact replacements and card revision',async t=>{
  const {engine,home,run,prepare}=await setup(t)
  fs.writeFileSync(path.join(home,'retrieval.json'),JSON.stringify({autoConsolidate:{enabled:false}}))
  for(const id of ['a','b','c','d']) engine.appendEntry({id,text:id,kind:'fact',scope:'项目'})
  await run(await prepare({id:'C',scope:'项目',title:'card',body:'body',source_ids:['a','b','c']}))
  engine.updateEntries([{id:'a',text:'edited'}])
  const file=path.join(home,'memories.jsonl'), revision=engine.readTopic('C').revision
  const rows=engine.readEntries().map(e=>e.id==='b'?{...e,superseded_by:''}:e.id==='c'?{...e,superseded_by:'d'}:e)
  fs.writeFileSync(file,rows.map(e=>JSON.stringify(e)).join('\n')+'\n')
  assert.deepEqual((await run({action:'repair'})).repaired,[{id:'b',previous:'',superseded_by:'C'}])
  assert.equal(engine.readTopic('C').revision,revision)
  assert.equal(engine.readTopic('C').status,'review')
  assert.equal(engine.readEntries().find(e=>e.id==='c').superseded_by,'d')
  assert.deepEqual((await run({action:'repair'})).repaired,[])
})

test('odd generation blocks readers, restart redoes pending operation, invalid generation fails closed',async t=>{
  const {home,engine,host}=await setup(t)
  const gen=path.join(home,'.store-generation'), redo=path.join(home,'.store-redo')
  const row={id:'recovered',text:'interrupted commit'}
  fs.writeFileSync(redo,JSON.stringify({opId:'fixture',phase:'prepared',base:0,target:2,files:[['memories.jsonl',JSON.stringify(row)+'\n']]}))
  fs.writeFileSync(gen,'1')
  await assert.rejects(host.call('memory_search',{query:'interrupted'}),/Retry|changed/)
  engine.ensureStore()
  assert.equal(fs.readFileSync(gen,'utf8'),'2')
  assert.equal(engine.readEntries()[0].id,row.id)
  assert(!fs.existsSync(redo))
  fs.unlinkSync(gen)
  assert.throws(()=>engine.ensureStore())
})
