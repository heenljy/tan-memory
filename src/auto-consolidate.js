// Keep source wording in claims. Surface text is a projection of the current
// claims; past wording and absorbed rows are never candidates for replacement.
import { digest, sameContext } from './relations.js'

const clean = text => text.trim().replace(/[。；;.!！]+$/u, '').trim()
const cue = /^(?:以后|今后|从现在起|更正[：:]?|改为|from now on\b|correction:\s*)\s*/iu
export const temporary = text => /(?:这一次|这次|本次|今天|仅限此次|this (?:time|trip|occasion)|today only)/iu.test(text)
const value = /(?:\d+(?:\.\d+)?|[零一二两三四五六七八九十百千万]+)(?:\s*(?:小时|分钟|天|度|%|°[CF]|ms|MB|GB|hours?))?/gu
function fragments(text) {
  return (text.match(/[^。；;\n]+/gu) || []).flatMap(part => {
    const parts=part.split(/[，,]\s*(?=(?:行程)?(?:超过|不足|至少|至多)|(?:乘|坐).+?时|otherwise\b)/u)
    if (parts.length>1 && !contextLead.test(parts[0]) && parts[0].replace(cue,'').length<=12) {
      parts.splice(0,2,parts[0]+'，'+parts[1])
    }
    return parts
  }).map(clean).filter(Boolean)
}
const contextLead = /^(.*?)\s*(?:优先|偏好|首选|默认|使用|采用|需要|必须|禁止|超过|不足|至少|至多|坐|乘|时[，,]|[：:]|\s+(?:prefers?|requires?|uses?|defaults? to|has|is)\s+)/iu
function subjectOf(text) {
  const head = text.replace(cue,'').replace(/^[，,\s]+/u,'')
  const lead = head.match(/^([^，,]{2,32})[，,]/u)?.[1]
  const subject = (lead || head).match(contextLead)?.[1] || lead
  return subject?.trim() || ''
}
function proposition(text) {
  return clean(text.replace(cue,'')).replace(/^[，,]\s*/u,'')
}
function shape(text) {
  return proposition(text).replace(value,'#').replace(/\s+/gu,' ')
}
function terms(text) {
  const words = new Set(text.toLowerCase().match(/[a-z][a-z0-9_-]+/g) || [])
  for (const part of text.match(/[\p{Script=Han}]+/gu) || []) {
    for (let i=1; i<part.length; i++) words.add(part.slice(i-1,i+1))
  }
  return words
}
function overlap(a,b) {
  const left = terms(a), right = terms(b)
  return [...left].filter(t => right.has(t))
}
function clauses(entry) {
  if (entry.claims_text===entry.text && Array.isArray(entry.claims) && entry.claims.length &&
      entry.claims.every(c=>c && typeof c.id==='string' && typeof c.text==='string' && Array.isArray(c.evidence))) return entry.claims
  return fragments(entry.text).map((text,i) => ({
    id: entry.id + '.' + digest(text).slice(0,12) + '.' + i, text, evidence:[entry.id],
    ...(entry.aspect && {aspect:entry.aspect})
  }))
}
// Direct edits are authoritative. Reuse the conclusion ID for unchanged text
// and for an unambiguous replacement, even if the user reordered paragraphs.
export function editedClaims(prev,next) {
  const previous=clauses(prev), fresh=clauses({...next,claims:undefined})
  const remaining=new Set(previous)
  const result=fresh.map(c=>{
    const old=previous.find(p=>remaining.has(p) && p.text===c.text)
    if (old) remaining.delete(old)
    return old || c
  })
  const added=result.filter(c=>!previous.includes(c))
  for (const c of added) {
    const matches=[...remaining].filter(p=>materialMatch(p,c))
    const old=matches.length===1 ? matches[0] : remaining.size===1 && added.length===1 ? [...remaining][0] : null
    if (old) { c.id=old.id; remaining.delete(old) }
  }
  return result
}

export function editEvidence(base,prev,next) {
  const previous=clauses(base)
  const supported=previous.filter(c=>c.evidence.includes(prev.id))
  if (!supported.length) return
  const current=next && !next.deleted && !next.archived && next.state!=='archived' && sameContext(base,next)
  const replacements=current ? editedClaims(prev,next) : []
  const kept=previous.flatMap(c=>{
    if (!supported.includes(c)) return [c]
    const old=clauses(prev).find(p=>normalizeClause(p.text,subject(base))===normalizeClause(c.text,subject(base)))
    const replacement=old && replacements.find(n=>n.id===old.id)
    if (replacement) {
      replacements.splice(replacements.indexOf(replacement),1)
      return [{...c,text:replacement.text,evidence:replacement.text===old.text ? c.evidence : [prev.id]}]
    }
    const evidence=c.evidence.filter(id=>id!==prev.id)
    return evidence.length ? [{...c,evidence}] : []
  })
  kept.push(...replacements)
  const text=joined(kept)
  return {id:base.id,text,claims:kept,claims_text:text,...(!kept.length && {state:'archived'})}
}
export function sourceClaims(entry) {
  return clauses(entry).map(c => ({...c, version:digest(c.text)}))
}
export function subject(entry) {
  return entry.subject || subjectOf(entry.text) || ''
}
function eligible(a,b) {
  const compatibleKinds = (a.kind || 'fact') === (b.kind || 'fact') ||
    [a.kind || 'fact', b.kind || 'fact'].every(k=>['fact','preference'].includes(k))
  return sameContext(a,b) && compatibleKinds &&
    (a.provenance || 'stated') === (b.provenance || 'stated') &&
    Boolean(a.locked) === Boolean(b.locked)
}
function materialMatch(a,b) {
  if (a.aspect && b.aspect) return a.aspect === b.aspect
  if (shape(a.text) === shape(b.text)) return true
  const property=text=>text.match(/^(.*?(?:[：:]|设为|设置为|保存为|指定为|默认使用|优先(?:选)?|首选|\bis set to\b|\bdefaults? to\b))/iu)?.[1]
  const key=property(a.text)
  if (key && key===property(b.text)) return true
  const condition = text=>text.match(/^(.+?时)[，,]/u)?.[1]
  if (condition(a.text) && condition(a.text)===condition(b.text)) {
    const noun=text=>text.split(/[，,]/u).pop().replace(/优先|默认|首选|改选|选择|选|考虑|使用|现在|以后/gu,'').trim()
    if (overlap(noun(a.text),noun(b.text)).length) return true
  }
  // Keep the action and unit. A common threshold alone cannot establish
  // that "take a flight" replaces "stay overnight".
  const conditional=text=>{
    const match=text.match(/(?:超过|大于|不足|低于|至少|至多)?(?:\d+(?:\.\d+)?|[零一二两三四五六七八九十百千万]+)(小时|分钟|天|公里)(?:以上|以下)?(.*)$/u)
    if (!match) return
    const action=match[2].replace(/^(?:时|才|再|就|可以|可|考虑|允许|能|选择|改为|改选|乘坐|乘|坐)+/u,'').trim()
    return action && match[1]+'|'+action
  }
  const oldCondition=conditional(a.text)
  return Boolean(oldCondition && oldCondition===conditional(b.text))
}
function subjectless(text,s) { return text.startsWith(s) ? text.slice(s.length).replace(/^[，,]\s*/u,'') : text }
function normalizeClause(text,s) {
  return subjectless(proposition(text),s)
    .replace(/优先(?:选择|选用|选)|首选/gu,'优先')
    .replace(/乘坐/gu,'坐')
    .replace(/的座位/gu,'座位')
}
function joined(claims) {
  const chinese = claims.some(c => /\p{Script=Han}/u.test(c.text))
  return claims.map(c=>c.text).join(chinese ? '，' : '; ') + (chinese ? '。' : '.')
}

export const isCorrection = e => cue.test(e.text) || e.change==='correction'
export function decisionText(text) {
  const short=clean(text).replace(/^决定/u,'')
  return (short.match(/\p{Script=Han}/gu) || []).length>=8 ? short : ''
}

function projection(base,incoming,claims,strength) {
  const text=joined(claims)
  if (text.length>200) return
  return {strength,text,claims,claims_text:text,subject:subject(base) || subject(incoming),
    importance:[base.importance || 'P2',incoming.importance || 'P2'].sort()[0]}
}

// A missing entity may only inherit from one eligible rule. Keep the original
// literal prefix and unit. A second value, extra condition or new entity vetoes substitution.
function ruleValue(text) {
  const number=/^(.*?)([+-]?\d+(?:\.\d+)*)(\s*(?:°[CF]|%|小时|分钟|天|度|件|次|ms|kg|MB|GB)?)$/u.exec(text)
  if (number) return {prefix:number[1],value:number[2],unit:number[3],numeric:true}
  // Only accept a delimited, single categorical value. Free-form prose has
  // no reliable slot boundary and must keep its own fact.
  const word=/^(?:(.*(?:\s|[：:]|设为|改为|更新为|调整为|为|是|=)))?([A-Za-z][\w-]*|[\p{Script=Han}]{1,12})$/u.exec(text)
  if (!word || /[零两三四五六七八九十百千万]|仅|只在|如果|必须|除非|以内|以外|之前|之后|才用|不得|不超过/u.test(word[2])) return null
  return {prefix:word[1] || '',value:word[2],unit:'',numeric:false}
}
function keyedCorrection(candidates,incoming) {
  const sentence=proposition(incoming.text)
  const normalize=s=>s.trim().replace(/[\s：:]/gu,'').replace(/(?:设为|改为|更新为|调整为|变为|为|是|=)$/u,'').toLowerCase()
  const matches=[], keyCounts=new Map()
  const words=(sentence.match(/[A-Za-z][\w-]*/gu) || []).map(t=>t.toLowerCase())
  let applicable=false
  for (const base of candidates) {
    if (!eligible(base,incoming) || temporary(base.text) || temporary(incoming.text)) continue
    const left=clauses(base)
    for (const claim of left) {
      const field=claim.text.match(/^([^：:，,；;]{1,80})[：:]\s*(.+)$/u)
      if (!field) continue
      const [,key,oldValue]=field
      const old=ruleValue(oldValue)
      const entity=old?.prefix.match(/[A-Za-z][\w-]*/u)?.[0]
      const hasKey=sentence.includes(key)
      const explicitEntity=entity && words.includes(entity.toLowerCase())
      if (!hasKey && !explicitEntity) continue
      applicable=true
      keyCounts.set(key,(keyCounts.get(key) || 0)+claim.text.split(key).length-1)
      if (!old || (hasKey && !sentence.startsWith(key)) || /[，,；;。]/u.test(sentence)) continue
      const tail=hasKey ? sentence.slice(key.length).replace(/^[：:]\s*/u,'') : sentence
      const next=ruleValue(tail)
      if (!next || next.numeric!==old.numeric || next.unit.trim()!==old.unit.trim()) continue
      const prefix=normalize(next.prefix)
      const inherited=hasKey && !explicitEntity
      const expected=inherited && entity ? old.prefix.replace(entity,'') : old.prefix
      if (prefix!==normalize(expected)) continue
      if (incoming.subject && base.subject && incoming.subject!==base.subject ||
          incoming.aspect && claim.aspect && incoming.aspect!==claim.aspect) continue
      const preserved=claim.text.slice(0,claim.text.length-old.value.length-old.unit.length)
      matches.push({base,key,claim,inherited,text:preserved+next.value+old.unit})
    }
  }
  if (!applicable) return undefined
  if (matches.length!==1) return null
  const {base,key,claim,inherited,text}=matches[0]
  if (inherited && keyCounts.get(key)!==1 || base.text.split(key).length>2) return null
  const updated=clauses(base).map(c=>c.id===claim.id ? {...c,text,evidence:[incoming.id]} : c)
  const plan=projection(base,incoming,updated,4)
  return plan ? {base,plan} : null
}

export function mergePlan(base, incoming) {
  return bestMerge([base],incoming)?.plan
}
function compareFacts(base, incoming) {
  if (!eligible(base,incoming) || temporary(base.text) || temporary(incoming.text)) return
  const s = subject(base), other = subject(incoming)
  if (s && other && s !== other) return
  const left = clauses(base), right = clauses(incoming)
  if (!left.length || !right.length) return
  const short=decisionText(incoming.text)
  if (left.length===1 && right.length===1 && short && short===decisionText(base.text) && clean(base.text)!==clean(incoming.text)) {
    const text=clean(base.text).length>clean(incoming.text).length ? clean(base.text) : clean(incoming.text)
    return projection(base,incoming,[{...left[0],text,evidence:[...new Set([...left[0].evidence,incoming.id])]}],3)
  }
  if (left.length===1 && right.length===1 && !isCorrection(incoming)) {
    const a=clean(base.text), b=clean(incoming.text)
    const [shorter,longer]=a.length<b.length ? [a,b] : [b,a]
    if (shorter!==longer && decisionText(shorter) && longer.includes(shorter)) return
  }
  const explicit = isCorrection(incoming)
  const sameSubject = Boolean(s && s === other)
  let strength = 0
  const result = left.map(c=>({...c,evidence:[...c.evidence]}))
  for (const next of right) {
    const text = normalizeClause(next.text,s)
    let index = result.findIndex(c=>normalizeClause(c.text,s) === text)
    if (index >= 0) strength = Math.max(strength,3)
    else {
      const matching = result.map((c,i)=>materialMatch({...c,text:normalizeClause(c.text,s)}, {...next,text}) ? i : -1).filter(i=>i>=0)
      if (matching.length) {
        if (!explicit || matching.length !== 1 || (!sameSubject && !(s && incoming.text.includes(s)) && shape(result[matching[0]].text)!==shape(text))) return
        index = matching[0]
        result[index].text = proposition(next.text)
        result[index].evidence = []
        strength = Math.max(strength,4)
      } else {
        // Complementary details must share a concrete subject and an object,
        // or carry distinct aspects explicitly supplied for that subject.
        const anchored = sameSubject && (next.aspect && left.every(c=>c.aspect && c.aspect!==next.aspect) ||
          left.some(c=>overlap(normalizeClause(c.text,s),text).some(t=>!['优先','先选','使用','采用','默认','可以','需要','prefer','uses'].includes(t))))
        if (!strength && !anchored && !right.some(r=>left.some(l=>normalizeClause(l.text,s)===normalizeClause(r.text,s)))) return
        // Two competing values for the same preference are ambiguous.
        if (sameSubject && left.some(c=>/^(?:优先|默认|首选|偏好)/.test(normalizeClause(c.text,s)) &&
          /^(?:优先|默认|首选|偏好)/.test(text)) && !next.aspect) return
        result.push({...next,evidence:[...next.evidence]})
        strength = Math.max(strength,1)
        continue
      }
    }
    result[index].evidence = [...new Set([...result[index].evidence,...next.evidence])]
  }
  return projection(base,incoming,result,strength)
}

export function bestMerge(candidates, entry) {
  if (isCorrection(entry)) {
    candidates=Array.from(candidates)
    const match=keyedCorrection(candidates,entry)
    if (match!==undefined) return match || undefined
  }
  let best, tied = false
  for (const base of candidates) {
    const plan = compareFacts(base,entry)
    if (!plan) continue
    if (!best || plan.strength > best.plan.strength) { best={base,plan}; tied=false }
    else if (plan.strength === best.plan.strength) tied=true
  }
  return tied ? undefined : best
}

export function contextKey(e) {
  return JSON.stringify([e.scope,e.project || '',[...new Set(e.routes || [])].sort()])
}
export function bucketBy(rows, key) {
  const groups = new Map()
  for (const row of rows) {
    const k = key(row)
    if (!groups.has(k)) groups.set(k,[])
    groups.get(k).push(row)
  }
  return groups
}

