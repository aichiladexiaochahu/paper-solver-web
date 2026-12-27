/* solver.js — 作答引擎（浏览器版）
 *
 * 设计原则与 Python 版一致：**宁可不答，不可乱答**。
 * 无 Key 时只做三件有把握的事：
 *   1. 从卷面「参考答案」区回填客观题答案（多卷混传时按分组隔离，防串号）；
 *   2. 为阅读/听力/完形题定位原文依据句；
 *   3. 仅当候选项显著领先时才给「本地推断答案」，并明确标注来源与置信度。
 * 其余题目保持 needs_llm=true，配好 Key 后一键补全。
 *
 * 移植注意：不使用 lookbehind（iOS Safari 16.4 以下不支持），
 * split_sentences 改用哨兵字符实现，与 Python 的 re.split 结果等价。
 */

const STOP_EN = new Set(`a an the and or but if then than that this these those of to in on at by for
with about against between into through during before after above below up down out off over
under again further once here there all any both each few more most other some such no nor
not only own same so too very can will just don should now is are was were be been being do
does did doing have has had having i you he she it we they them his her its our your their
what which who whom whose when where why how`.split(/\s+/).filter(Boolean));

/* 英文按词、中文按字 + 二元组，统一小写 */
export function tokenize(text) {
  if (!text) return [];
  const t = String(text).toLowerCase();
  const en = (t.match(/[a-z][a-z'\-]+|\d+/g) || []).filter(w => !STOP_EN.has(w) && w.length > 1);
  const cjk = t.match(/[\u4e00-\u9fff]/g) || [];
  const grams = [];
  for (let i = 0; i < cjk.length - 1; i++) grams.push(cjk[i] + cjk[i + 1]);
  return [...en, ...cjk, ...grams];
}

function overlap(a, b) {
  if (!a.length || !b.length) return 0;
  const sa = new Set(a), sb = new Set(b);
  let inter = 0;
  for (const x of sa) if (sb.has(x)) inter++;
  if (!inter) return 0;
  return inter / (Math.sqrt(sa.size) * Math.sqrt(sb.size));
}

/* 把 PDF/OCR 的硬换行重新拼成正常句子：
   上一行不以句末标点结尾、且下一行以小写字母/中文/数字开头 → 视为同句被折断 */
export function reflow(text) {
  if (!text) return '';
  const out = [];
  for (const raw of String(text).split('\n')) {
    const t = raw.trim();
    if (!t) { out.push(''); continue; }
    if (out.length && out[out.length - 1]) {
      const prev = out[out.length - 1];
      const c0 = t[0], cl = prev[prev.length - 1];
      const joinable = !'.!?。！？；;:：'.includes(cl)
        && (c0 === c0.toLowerCase() && /[a-z]/.test(c0)
            || (c0 >= '\u4e00' && c0 <= '\u9fff')
            || /\d/.test(c0));
      if (joinable) {
        const bothCjk = cl >= '\u4e00' && cl <= '\u9fff' && c0 >= '\u4e00' && c0 <= '\u9fff';
        out[out.length - 1] = prev + (bothCjk ? '' : ' ') + t;
        continue;
      }
    }
    out.push(t);
  }
  return out.join('\n');
}

const SENTINEL = '\u0001';
export function splitSentences(text) {
  if (!text) return [];
  let s = reflow(text);
  /* 对应 Python: re.split(r"(?<=[\.!?。！？])\s+|(?<=[\.!?])(?=[A-Z\u4e00-\u9fff])|\n{2,}") */
  s = s.replace(/\n{2,}/g, SENTINEL);
  s = s.replace(/([.!?。！？])\s+/g, `$1${SENTINEL}`);
  s = s.replace(/([.!?])(?=[A-Z\u4e00-\u9fff])/g, `$1${SENTINEL}`);
  return s.split(SENTINEL).map(x => x.trim()).filter(x => x.length > 3);
}

/* 返回 [最相关的原文句子, 各选项得分排序] */
export function localEvidence(q, extraCorpus = '') {
  const corpus = reflow([q.passage, q.transcript, extraCorpus].filter(Boolean).join('\n'));
  if (!corpus || !q.options?.length) return [[], []];

  const sents = splitSentences(corpus);
  if (!sents.length) return [[], []];
  const stemTokens = tokenize(q.stem);
  const scored = sents
    .map(s => [overlap(stemTokens, tokenize(s)), s])
    .sort((a, b) => b[0] - a[0]);
  const topSents = scored.slice(0, 4).filter(([sc]) => sc > 0.05).map(([, s]) => s);

  /* 用「题干 + 高分句」作为上下文给每个选项打分 */
  const ctx = [...stemTokens];
  for (const s of topSents) ctx.push(...tokenize(s));
  const low = corpus.toLowerCase();
  const optScores = q.options.map(o => {
    let sc = overlap(tokenize(o.text), ctx);
    const key = String(o.text).toLowerCase().replace(/^[\s.,;]+|[\s.,;]+$/g, '');
    if (key && key.length > 3 && low.includes(key)) sc += 0.35;   // 原文直接出现，额外加权
    return [o.key, Math.round(sc * 10000) / 10000];
  }).sort((a, b) => b[1] - a[1]);
  return [topSents, optScores];
}

/* 就地修改 questions，返回统计。answerKeyByGroup 优先于全局 answerKey */
export function localSolve(questions, answerKey = {}, transcript = '', answerKeyByGroup = null) {
  const stats = { from_key: 0, local_guess: 0, evidence: 0, need_llm: 0 };
  for (const q of questions) {
    /* 1) 卷面/答案册回填。小题 (1)(2) 不与大题号混用，避免张冠李戴 */
    let keymap = answerKey;
    if (answerKeyByGroup) keymap = answerKeyByGroup[q.group ?? 0] || {};
    if (!q.answer && Object.keys(keymap).length
        && !String(q.number).startsWith('(') && !q.parent_number) {
      const kn = String(q.number).trim();
      if (keymap[kn] !== undefined) {
        q.answer = keymap[kn];
        q.answer_source = 'answer_key';
        q.needs_llm = false;
        q.explanation = q.explanation || '答案取自试卷所附参考答案，非模型推断。';
        stats.from_key++;
      }
    }
    if (q.answer_source === 'printed') { stats.from_key++; q.needs_llm = false; }

    /* 2) 证据定位 */
    const corpus = q.qtype === 'listening' ? transcript : '';
    const [ev, scores] = localEvidence(q, corpus);
    if (ev.length) { q.evidence = ev.slice(0, 3); stats.evidence++; }
    if (scores.length && !q.answer) {
      const best = scores[0];
      const second = scores.length > 1 ? scores[1] : ['', 0];
      /* 只有显著领先才敢给答案，否则留空等 Key */
      if (best[1] > 0.25 && best[1] >= second[1] * 1.35) {
        q.answer = best[0];
        q.answer_source = 'local';
        q.note = `本地词面匹配推断，置信度 ${best[1].toFixed(2)}（次优 ${second[0]}:${second[1].toFixed(2)}）。建议配置大模型 Key 复核。`;
        q.needs_llm = true;                     // 仍建议复核
        stats.local_guess++;
      }
    }
    if (q.needs_llm && q.qtype !== 'essay') stats.need_llm++;
  }
  return stats;
}

/* ------------------------------------------------------------ 大模型（可选） */
const SOLVE_SYSTEM = `你是一位经验丰富的中国中学全科教师，正在为学生批改并讲解试卷。

请针对给出的每道题作答并讲解。严格要求：
1. 只输出 JSON，格式为 {"results": [{"number": "题号原文", "answer": "最终答案", "explanation": "解析", "knowledge_points": ["考点"], "confidence": 0.95}]}
2. number 必须与输入的 number 完全一致，不得改写、不得漏题、不得凭空增加。
3. answer 规则：
   - 选择题只写字母，如 "B"；多选题写字母连写，如 "ACD"；
   - 填空题写答案内容，多空用 " | " 分隔；
   - 解答题/作文写完整作答过程与最终结果，可用 Markdown；
   - 听力题若无录音原文依据，answer 填 ""，并在 explanation 说明「缺少听力原文，无法确定」。
4. explanation 用中文，说清「为什么选它」以及「其他选项为什么错」，理科题给出完整推导步骤，公式用 LaTeX 的 $...$ 包裹。
5. 题目信息不足（图片缺失、材料被截断）时，confidence 给低分并在 explanation 指出缺什么，不要编造。`;

function pack(q) {
  const d = { number: q.number, section: q.section, type: q.qtype, stem: String(q.stem || '').slice(0, 3000) };
  if (q.options?.length) {
    d.options = {};
    for (const o of q.options) d.options[o.key] = String(o.text).slice(0, 400);
  }
  if (q.passage) d.passage = String(q.passage).slice(0, 6000);
  if (q.transcript) d.transcript = String(q.transcript).slice(0, 6000);
  return d;
}

/* 三级 JSON 抽取：直接 parse → 去 ```json 围栏 → 抓第一个 {...} */
export function parseJsonLoose(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  try { return JSON.parse(s); } catch { /* fall through */ }
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
  if (fenced) { try { return JSON.parse(fenced[1].trim()); } catch { /* fall through */ } }
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(s.slice(a, b + 1)); } catch { /* ignore */ } }
  return null;
}

async function chat(cfg, messages, onStatus) {
  const url = (cfg.baseUrl || 'https://ark.cn-beijing.volces.com/api/v3').replace(/\/$/, '') + '/chat/completions';
  const body = { model: cfg.model || 'doubao-seed-1-6-250615', messages, temperature: cfg.temperature ?? 0.2 };
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`大模型接口 ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const j = await r.json();
  return j.choices?.[0]?.message?.content || '';
}

/* 分批作答，按大题排序以节省 token（同组题目共享材料） */
export async function llmSolve(questions, cfg, batch = 6, onStatus) {
  const todo = questions.filter(q => q.needs_llm && q.qtype !== 'essay');
  const stats = { solved: 0, failed: 0, batches: 0 };
  if (!todo.length) return stats;
  const sorted = [...todo].sort((a, b) => (a.section || '').localeCompare(b.section || '') || a.seq - b.seq);
  for (let i = 0; i < sorted.length; i += batch) {
    const part = sorted.slice(i, i + batch);
    onStatus?.(`大模型作答 ${i + 1}-${i + part.length} / ${sorted.length}`);
    try {
      const raw = await chat(cfg, [
        { role: 'system', content: SOLVE_SYSTEM },
        { role: 'user', content: JSON.stringify({ questions: part.map(pack) }) },
      ]);
      const parsed = parseJsonLoose(raw);
      const results = parsed?.results || parsed?.data || [];
      const byNum = new Map(results.map(r => [String(r.number), r]));
      for (const q of part) {
        const r = byNum.get(String(q.number));
        if (!r) continue;
        if (r.answer !== undefined && String(r.answer).trim()) {
          q.answer = String(r.answer).trim();
          q.answer_source = 'llm';
          q.needs_llm = false;
        }
        if (r.explanation) q.explanation = String(r.explanation);
        if (r.confidence !== undefined) q.llm_confidence = Number(r.confidence) || 0;
        if (Array.isArray(r.knowledge_points)) q.knowledge_points = r.knowledge_points;
        stats.solved++;
      }
      stats.batches++;
    } catch (e) {
      stats.failed += part.length;
      onStatus?.(`⚠ 本批作答失败：${e.message}`);
    }
  }
  return stats;
}
