import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {createRequire} from 'node:module'
import * as engine from '../src/engine.js'
import { makeStore, fakeHost } from './helpers.mjs'

// Check the descriptor format accepted by defineTool, including nested closed
// objects. This gate also runs in a clean checkout without a DSH installation.
function check(schema, value, path) {
  if (schema.oneOf) {
    const valid=schema.oneOf.filter(s=>{try {check(s,value,path);return true} catch {return false}})
    assert.equal(valid.length,1,path+' must match exactly one schema')
    return
  }
  const type=value===null ? 'null' : Array.isArray(value) ? 'array' : typeof value
  if (schema.type) assert.equal(type,schema.type,path)
  if (schema.enum) assert(schema.enum.includes(value),path)
  if (type==='array' && schema.items) value.forEach((v,i)=>check(schema.items,v,path+'['+i+']'))
  if (type==='object') {
    const props=schema.properties || {}
    for (const [key,s] of Object.entries(props)) {
      if (s.required===true || schema.required?.includes?.(key)) assert(Object.hasOwn(value,key),path+' missing '+key)
    }
    for (const [key,v] of Object.entries(value)) {
      if (props[key]) check(props[key],v,path+'.'+key)
      else assert.notEqual(schema.additionalProperties,false,path+' undeclared '+key)
    }
  }
}

test('validate live outputs of every memory_* tool against its public contract',async t=>{
  const home=makeStore()
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  const host=fakeHost(engine,home), tested=new Set()
  const sdk=process.env.DSH_INSTALL_DIR && createRequire(path.resolve(process.env.DSH_INSTALL_DIR,'package.json'))('@deepseek-ai/dsh-tools')
  const tools=new Map(host.tools.filter(t=>t.name.startsWith('memory_')).map(t=>[t.name,t]))
  async function call(name,args={}) {
    const out=await host.call(name,args)
    const descriptor=tools.get(name)
    check(descriptor.output.schema,out,name)
    if (sdk) assert.deepEqual(sdk.validateJsonSchemaValue(sdk.defineTool(descriptor).output.schema,out),[],name)
    tested.add(name)
    return out
  }
  const {id}=await call('memory_add',{text:'契约测试渠道：npm',scope:'项目'})
  await call('memory_get',{id})
  await call('memory_retag',{items:[{id,routes:['demo/工具链']}]})
  await call('memory_summarize',{title:'契约测试',scope:'项目',summary:'契约测试渠道已记录'})
  await call('memory_search',{query:'契约测试'})
  await call('memory_recall',{query:'契约测试'})
  await call('memory_group',{routes:['demo/工具链']})
  await call('memory_consolidate',{action:'report'})
  await call('memory_forget',{id});await call('memory_restore',{id})
  const out=await call('memory_stats')
  const broken=structuredClone(tools.get('memory_stats').output.schema)
  delete broken.properties.conflicted_sources
  assert.throws(()=>check(broken,out,'memory_stats'),/undeclared conflicted_sources/)
  assert.equal(tested.size,11)
  assert.deepEqual(tested,new Set(tools.keys()))
})
