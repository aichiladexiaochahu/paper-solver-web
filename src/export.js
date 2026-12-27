/* export.js — 导出 Word / Markdown / JSON / 打印 PDF
 *
 * Word 用「HTML + application/msword」的方式生成 .doc：
 * 不引入任何第三方库，手机上的 Word / WPS 都能直接打开，且答案可标红加粗。
 * 原题截图以 base64 内嵌——Word 对内嵌图支持不稳定，所以图片仅作锦上添花，
 * 文字内容始终完整；需要带图的完整版走「打印 → 存为 PDF」，那条路图片一定在。
 */

import { TYPE_BY_NAME } from './segment.js';

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function nl2br(s) { return esc(s).replace(/\n/g, '<br>'); }

export function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 1500);
}

function safeName(title) {
  const t = String(title || '试卷解析').replace(/[\\/:*?"<>|\r\n]+/g, '_').slice(0, 60);
  return t || '试卷解析';
}

/* ------------------------------------------------------------ Markdown */
export function toMarkdown(result, { blank = false } = {}) {
  const { title = '试卷解析', preamble = '', sections = [], questions = [], listening } = result;
  const L = [];
  L.push(`# ${title}`, '');
  if (preamble) L.push('> ' + preamble.replace(/\n/g, '\n> '), '');
  L.push(`- 题目数：${questions.length}`, `- 大题数：${sections.length}`);
  if (listening?.text) L.push(`- 听力：${listening.engine || ''}，时长 ${(listening.duration || 0).toFixed(1)} 秒`);
  L.push('', '---', '');

  let lastSection = null;
  for (const q of questions) {
    if (q.section && q.section !== lastSection) {
      lastSection = q.section;
      L.push(`## ${q.section}`, '');
    }
    const tn = TYPE_BY_NAME[q.qtype] || q.qtype;
    L.push(`### ${q.number}. （${tn}）`, '');
    if (q.passage) L.push('**材料**', '', q.passage, '');
    if (q.stem) L.push(q.stem, '');
    for (const o of q.options || []) L.push(`- **${o.key}.** ${o.text}`);
    if (q.options?.length) L.push('');
    if (q.transcript) L.push('**听力原文**', '', q.transcript, '');
    if (q.evidence?.length) L.push('**原文依据**', '', ...q.evidence.map(e => `> ${e}`), '');
    if (blank) {
      L.push('**答案**：＿＿＿＿＿＿', '');
    } else {
      if (q.answer) L.push(`**答案**：\`${q.answer}\`${q.answer_source ? ` （来源：${sourceName(q.answer_source)}）` : ''}`, '');
      if (q.explanation) L.push('**解析**', '', q.explanation, '');
      if (q.note) L.push(`> ⚠ ${q.note}`, '');
      L.push('');
    }
  }
  return L.join('\n');
}

function sourceName(s) {
  return { printed: '卷面已印', answer_key: '卷面参考答案', llm: '大模型作答', local: '本地推断' }[s] || s;
}

/* ------------------------------------------------------------ Word (.doc) */
export function toDocHtml(result, { blank = false } = {}) {
  const { title = '试卷解析', preamble = '', questions = [], listening } = result;
  const body = [];
  body.push(`<h1 style="font-size:20pt;text-align:center">${esc(title)}</h1>`);
  if (blank) body.push(`<p style="text-align:center;color:#888">（试卷版 · 已去除全部答案）</p>`);
  if (preamble) body.push(`<p style="color:#555;font-size:9pt">${nl2br(preamble)}</p>`);
  body.push(`<p style="color:#555;font-size:9pt">共 ${questions.length} 题${listening?.text ? `｜听力时长 ${(listening.duration || 0).toFixed(1)} 秒` : ''}</p><hr>`);

  let lastSection = null;
  for (const q of questions) {
    if (q.section && q.section !== lastSection) {
      lastSection = q.section;
      body.push(`<h2 style="font-size:13pt;margin-top:16pt;border-left:4px solid #3b5bdb;padding-left:8px">${esc(q.section)}</h2>`);
    }
    const tn = TYPE_BY_NAME[q.qtype] || q.qtype;
    body.push(`<p style="margin:12pt 0 4pt"><b>${esc(q.number)}.</b> <span style="color:#888;font-size:9pt">［${esc(tn)}${q.parent_number ? ` · 小题，属第${esc(q.parent_number)}题` : ''}］</span></p>`);
    if (q.crop && !blank) {
      body.push(`<p><img src="${q.crop}" width="520" style="border:1px solid #ddd"></p>`);
    }
    if (q.passage) body.push(`<p style="color:#444;font-size:10pt;background:#f7f7f7;padding:6pt">${nl2br(q.passage)}</p>`);
    if (q.stem) body.push(`<p style="font-size:11pt">${nl2br(q.stem)}</p>`);
    for (const o of q.options || []) {
      body.push(`<p style="margin:2pt 0 2pt 18pt;font-size:11pt"><b>${esc(o.key)}.</b> ${esc(o.text)}</p>`);
    }
    if (q.transcript) {
      body.push(`<p style="font-size:9.5pt;color:#2b6cb0;background:#f0f6ff;padding:6pt"><b>听力原文：</b>${nl2br(q.transcript)}</p>`);
    }
    if (q.evidence?.length) {
      body.push(`<p style="font-size:9.5pt;color:#555"><b>原文依据：</b><br>${q.evidence.map(e => '· ' + esc(e)).join('<br>')}</p>`);
    }
    if (blank) {
      body.push(`<p style="font-size:11pt">答：${'＿'.repeat(24)}</p>`);
      if (q.qtype === 'answer' || q.qtype === 'essay') {
        body.push('<p style="color:#ccc">' + '＿'.repeat(40) + '<br>' + '＿'.repeat(40) + '<br>' + '＿'.repeat(40) + '</p>');
      }
    } else {
      if (q.answer) {
        body.push(`<p style="font-size:11pt"><b style="color:#c92a2a">【答案】${esc(q.answer)}</b> <span style="color:#999;font-size:9pt">${esc(sourceName(q.answer_source))}</span></p>`);
      } else if (q.needs_llm) {
        body.push(`<p style="font-size:9.5pt;color:#e67700">未作答（本地引擎不作推断，配置大模型 Key 后可一键补全）</p>`);
      }
      if (q.explanation) body.push(`<p style="font-size:10pt;color:#333"><b>解析：</b>${nl2br(q.explanation)}</p>`);
      if (q.note) body.push(`<p style="font-size:9pt;color:#e67700">⚠ ${esc(q.note)}</p>`);
    }
  }

  return `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40">
<head><meta charset="utf-8"><title>${esc(title)}</title>
<!--[if gte mso 9]><xml><w:WordDocument><w:View>Print</w:View><w:Zoom>100</w:Zoom></w:WordDocument></xml><![endif]-->
<style>
@page { size: A4; margin: 2cm; }
body { font-family: "宋体", SimSun, "Times New Roman", serif; font-size: 11pt; line-height: 1.6; }
h1,h2,h3 { font-family: "黑体", SimHei, sans-serif; }
</style></head><body>${body.join('\n')}</body></html>`;
}

export function exportDoc(result, opts = {}) {
  const html = toDocHtml(result, opts);
  const name = `${safeName(result.title)}${opts.blank ? '_试卷版(无答案)' : '_完整解析'}.doc`;
  /* \ufeff BOM 让 Word 正确识别 UTF-8，否则中文会乱码 */
  download(new Blob(['\ufeff', html], { type: 'application/msword;charset=utf-8' }), name);
  return name;
}

export function exportMarkdown(result, opts = {}) {
  const md = toMarkdown(result, opts);
  const name = `${safeName(result.title)}${opts.blank ? '_试卷版' : '_完整解析'}.md`;
  download(new Blob([md], { type: 'text/markdown;charset=utf-8' }), name);
  return name;
}

export function exportJson(result) {
  const name = `${safeName(result.title)}_数据.json`;
  const payload = {
    title: result.title, preamble: result.preamble, generated_at: new Date().toISOString(),
    meta: result.meta || {}, sections: result.sections, questions: result.questions,
    listening: result.listening ? { ...result.listening, segments: undefined } : null,
    listening_segments: result.listening?.segments || null,
  };
  download(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' }), name);
  return name;
}

export function exportAnswerKey(result) {
  const rows = result.questions
    .filter(q => q.answer)
    .map(q => `${q.number}. ${q.answer}${q.answer_source ? `   （${sourceName(q.answer_source)}）` : ''}`);
  const name = `${safeName(result.title)}_答案册.md`;
  download(new Blob([`# ${result.title} · 答案册\n\n${rows.join('\n')}\n`],
    { type: 'text/markdown;charset=utf-8' }), name);
  return name;
}

export function exportSrt(result) {
  if (!result.listening?.segments?.length) return null;
  const name = `${safeName(result.title)}_听力字幕.srt`;
  download(new Blob([result.listening.srt || ''], { type: 'text/plain;charset=utf-8' }), name);
  return name;
}

/* 打印用样式：走浏览器「打印 → 存为 PDF」，图片一定能带上 */
export function printResult(result) {
  const html = toDocHtml(result, {});
  const w = window.open('', '_blank');
  if (!w) throw new Error('浏览器拦截了弹出窗口，请允许后重试');
  w.document.write(`<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(result.title)}</title>
<style>
body{font-family:"宋体",SimSun,serif;font-size:12pt;line-height:1.65;margin:20px;color:#111}
img{max-width:100%;height:auto}
h1{font-size:19pt;text-align:center} h2{font-size:13.5pt}
@page{margin:1.6cm}
</style></head><body>${html.replace(/^[\s\S]*?<body>/, '').replace(/<\/body>[\s\S]*$/, '')}
<script>window.onload=function(){setTimeout(function(){window.print()},400)}</script>
</body></html>`);
  w.document.close();
}
