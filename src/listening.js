/* listening.js — 浏览器端听力导入、转写与三级对齐
 *
 * 转写有三条路，按可用性依次降级，任何一条都不该让功能直接失效：
 *   1. 配了大模型 Key → 走 ASR 接口（最快最准）
 *   2. 没 Key → transformers.js 在浏览器里跑 whisper-tiny
 *      （模型走 hf-mirror.com，国内可达；编码器 9MB + 解码器 29MB，手机上偏慢）
 *   3. 都不行 → 手动粘贴听力原文，照样能对齐到每道题
 *
 * 对齐策略逐条移植自 Python 版 app/pipeline/listening.py，行为保持一致。
 */

const NUM_WORDS = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8,
  nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14,
  fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20,
};
const NUM_ALT = Object.keys(NUM_WORDS).join('|');
const RE_Q_MARK = new RegExp(`(?:question|number|no\\.?)\\s*(\\d{1,3}|${NUM_ALT})\\b`, 'i');
const GAP_SEC = 0.9;                                  // 对应 Python 的 listening_gap_sec

function markValue(raw) {
  if (/^\d+$/.test(raw)) return parseInt(raw, 10);
  return NUM_WORDS[raw.toLowerCase()] ?? null;
}

/* 按句切分，但不用 lookbehind。
   含 (?<=...) 的正则字面量在 iOS Safari 16.4 以下会在模块解析阶段直接抛
   SyntaxError，整个 listening.js 就加载不出来了。
   做法：先把切分点替换成哨兵 \u0001 再 split，结果与
   /(?<=[.!?。！？])\s+|\n+/ 完全一致（$1 未参与匹配时替换为空串）。 */
const RE_SENT_SPLIT = /([.!?。！？])\s+|\n+/g;
function splitSentencesPlain(t) {
  return String(t || '')
    .replace(RE_SENT_SPLIT, '$1\u0001')
    .split('\u0001')
    .map(s => s.trim())
    .filter(Boolean);
}

/* ------------------------------------------------------------ 切分 */
function splitByGaps(segments, target, minGap = 0) {
  if (target <= 1 || segments.length <= 1) return [segments];
  const gaps = [];
  for (let i = 1; i < segments.length; i++) gaps.push([segments[i].start - segments[i - 1].end, i]);
  gaps.sort((a, b) => (b[0] - a[0]) || (a[1] - b[1]));
  const threshold = Math.max(minGap, GAP_SEC);
  let picked = gaps.filter(([g]) => g >= threshold).map(([, i]) => i).slice(0, target - 1);
  for (const [, i] of gaps) {
    if (picked.length >= target - 1) break;
    if (!picked.includes(i)) picked.push(i);
  }
  picked = picked.sort((a, b) => a - b).slice(0, target - 1);
  const bounds = [0, ...picked, segments.length];
  const out = [];
  for (let k = 0; k < bounds.length - 1; k++) {
    if (bounds[k] < bounds[k + 1]) out.push(segments.slice(bounds[k], bounds[k + 1]));
  }
  return out;
}

export function splitByQuestions(segments, target, minGap = 0) {
  /* 切成 target 段：优先在「Question N」口播标记处切，其次在长静音处切 */
  if (!segments.length) return [];
  if (target <= 1) return [segments];

  const marks = [], seen = [];
  segments.forEach((s, i) => {
    const m = RE_Q_MARK.exec(s.text);
    if (m) {
      const v = markValue(m[1]);
      if (v && !seen.includes(v) && (!seen.length || v === seen[seen.length - 1] + 1)) {
        seen.push(v); marks.push(i);
      }
    }
  });
  if (marks.length >= Math.max(2, target - 2)) {
    const mk = marks.slice(0, target);
    const groups = [];
    for (let k = 0; k < mk.length; k++) {
      const end = k + 1 < mk.length ? mk[k + 1] : segments.length;
      if (mk[k] < end) groups.push(segments.slice(mk[k], end));
    }
    if (groups.length === target) return groups;
  }
  return splitByGaps(segments, target, minGap);
}

export function mapByMarks(segments) {
  /* 识别录音里口播的 "Question 1 / Number one"，建立 题号→文本 映射 */
  const out = {};
  let cur = null;
  for (const s of segments) {
    const m = RE_Q_MARK.exec(s.text);
    if (m) {
      const v = markValue(m[1]);
      if (v) {
        cur = v;
        const tail = s.text.slice(m.index + m[0].length).replace(/^[\s.,;:]+|[\s.,;:]+$/g, '');
        out[cur] = out[cur] || [];
        if (tail) out[cur].push(tail);
        continue;
      }
    }
    if (cur !== null) { (out[cur] = out[cur] || []).push(s.text); }
  }
  const res = {};
  for (const [k, v] of Object.entries(out)) if (v.length) res[k] = v.join(' ').trim();
  return res;
}

export function detectGroups(listeningQuestions) {
  /* 从卷面推断听力分组：「听第X段材料，回答第N至M题」即成组 */
  const groups = [];
  let cur = [], lastMarker = null;
  for (const q of listeningQuestions) {
    const hay = `${q.stem || ''} ${q.section || ''} ${q.passage || ''}`;
    const num = String(q.number || '').replace(/[()（）]/g, '');
    if (!/^\d+$/.test(num)) continue;
    const m = /听\s*第?\s*([一二三四五六七八九十\d]+)\s*段/.exec(hay)
           || /回答第?\s*(\d{1,3})\s*[至到\-~—]\s*(\d{1,3})\s*题/.exec(hay);
    const marker = m ? m[0] : null;
    if (marker && marker !== lastMarker) {
      if (cur.length) groups.push(cur);
      cur = []; lastMarker = marker;
    }
    cur.push(parseInt(num, 10));
  }
  if (cur.length) groups.push(cur);
  return groups.length > 1 ? groups : [];   // 只有 1 组等于没分组信息
}

export function alignToQuestions(segments, listeningQuestions, groups = null) {
  /* 三级策略，越靠前越可信：口播题号 → 卷面分组 → 静音平均切分 */
  if (!segments.length || !listeningQuestions.length) return {};
  const nums = [];
  for (const q of listeningQuestions) {
    const n = String(q.number || '').replace(/[()（）]/g, '');
    if (/^\d+$/.test(n)) nums.push(parseInt(n, 10));
  }
  if (!nums.length) return {};

  /* 策略 1：口播题号 */
  const marked = mapByMarks(segments);
  const hit = nums.filter(n => marked[n] !== undefined).length;
  if (hit >= Math.max(2, Math.floor(nums.length * 0.6))) {
    const full = segments.map(s => s.text).join(' ').trim();
    const out = {};
    for (const n of nums) {
      out[String(n)] = marked[n] !== undefined
        ? marked[n]
        /* 录音里没口播这题的题号（Whisper 漏识或题号被连读吞掉）：
           回填完整原文并显式标注，绝不留空 */
        : '[未定位到本题独立录音片段，以下为完整听力原文]\n' + full;
    }
    if (Object.keys(out).length) return out;
  }

  /* 策略 2：卷面分组 */
  if (groups && groups.length > 1) {
    const macro = splitByGaps(segments, groups.length);
    if (macro.length === groups.length) {
      const out = {};
      macro.forEach((part, gi) => {
        const group = groups[gi];
        const shared = part.map(s => s.text).join(' ').trim();
        if (group.length === 1) { out[String(group[0])] = shared; return; }
        const sub = splitByGaps(part, group.length);
        group.forEach((n, i) => {
          out[String(n)] = i < sub.length ? sub[i].map(s => s.text).join(' ').trim() : shared;
        });
        /* 长对话/短文材料通常整段共享，附上完整材料便于对照 */
        for (const n of group) {
          out[String(n)] = ((out[String(n)] || '') + `\n\n[本组完整材料] ${shared}`).trim();
        }
      });
      if (Object.keys(out).length) return out;
    }
  }

  /* 策略 3：静音平均切分 */
  const parts = splitByQuestions(segments, nums.length);
  const full = segments.map(s => s.text).join(' ').trim();
  const out = {};
  nums.forEach((n, i) => {
    out[String(n)] = i < parts.length ? parts[i].map(s => s.text).join(' ').trim() : full;
  });
  return out;
}

export function segmentsToSrt(segments) {
  const ts = v => {
    const h = Math.floor(v / 3600), m = Math.floor(v % 3600 / 60);
    const s = Math.floor(v % 60), ms = Math.round((v - Math.floor(v)) * 1000);
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
  };
  return segments.map((s, i) =>
    `${i + 1}\n${ts(s.start)} --> ${ts(s.end)}\n${s.text.trim()}\n`).join('\n');
}

/* ------------------------------------------------------------ 音频解码 */
/* 浏览器解码 → 单声道 → 重采样到 16kHz Float32（Whisper 要求） */
export async function decodeAudioTo16k(file, onStatus) {
  onStatus?.('解码音频…');
  const buf = await file.arrayBuffer();
  const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!AC) throw new Error('当前浏览器不支持 AudioContext，无法解码音频');
  const ctx = new AC();
  let decoded;
  try { decoded = await ctx.decodeAudioData(buf); }
  finally { try { await ctx.close(); } catch { /* ignore */ } }

  const sr = decoded.sampleRate;
  const ch0 = decoded.getChannelData(0);
  let mono = ch0;
  if (decoded.numberOfChannels > 1) {
    const ch1 = decoded.getChannelData(1);
    mono = new Float32Array(ch0.length);
    for (let i = 0; i < ch0.length; i++) mono[i] = (ch0[i] + ch1[i]) / 2;
  }
  if (sr === 16000) return { audio: mono, duration: decoded.duration, sampleRate: sr };

  /* 线性插值重采样到 16k */
  const ratio = 16000 / sr;
  const outLen = Math.floor(mono.length * ratio);
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const src = i / ratio;
    const i0 = Math.floor(src), i1 = Math.min(mono.length - 1, i0 + 1);
    const f = src - i0;
    out[i] = mono[i0] * (1 - f) + mono[i1] * f;
  }
  return { audio: out, duration: decoded.duration, sampleRate: 16000 };
}

/* ------------------------------------------------------------ 转写实现 */
let _pipe = null, _pipeModel = '';

export async function transcribeBrowser(file, opts = {}, onStatus, onProgress) {
  const model = opts.model || 'Xenova/whisper-tiny';
  const host = opts.mirror === false ? 'https://huggingface.co/' : 'https://hf-mirror.com/';
  onStatus?.(`加载浏览器语音模型 ${model}（首次约 40MB）…`);
  const tf = await import(`${'https://cdn.jsdelivr.net/npm'}/@huggingface/transformers@3`);
  tf.env.allowLocalModels = false;
  tf.env.remoteHost = host;
  tf.env.useBrowserCache = true;

  if (!_pipe || _pipeModel !== model) {
    const device = opts.device || (await hasWebGPU() ? 'webgpu' : 'wasm');
    _pipe = await tf.pipeline('automatic-speech-recognition', model, {
      device,
      progress_items: (p) => {
        if (p.status === 'progress' && p.total) {
          onStatus?.(`下载模型 ${Math.round((p.loaded / p.total) * 100)}%`);
        }
      },
    });
    _pipeModel = model;
  }

  const { audio, duration } = await decodeAudioTo16k(file, onStatus);
  onStatus?.(`转写中（音频 ${duration.toFixed(1)} 秒，浏览器端计算，请耐心等待）…`);
  const t0 = Date.now();
  const out = await _pipe(audio, {
    chunk_length_s: 30, stride_length_s: 5, return_timestamps: true,
    language: opts.language || 'en', task: 'transcribe',
  });

  const chunks = (out.chunks || []).filter(c => c.text?.trim());
  /* 有些模型不返回 timestamps，退化为按句均分时间轴 */
  let segments;
  if (chunks.length && chunks[0].timestamp) {
    segments = chunks.map(c => ({
      start: Number(c.timestamp[0] ?? 0),
      end: Number(c.timestamp[1] ?? c.timestamp[0] ?? 0),
      text: c.text.trim(),
    }));
  } else {
    const texts = chunks.length ? chunks.map(c => c.text.trim())
                                : splitSentencesPlain(out.text);
    const step = duration / Math.max(1, texts.length);
    segments = texts.map((t, i) => ({ start: i * step, end: (i + 1) * step, text: t }));
  }
  onProgress?.(1);
  return {
    engine: `browser_whisper(${model.split('/').pop()})`,
    language: opts.language || 'en',
    duration, segments,
    text: segments.map(s => s.text).join(' '),
    elapsed_sec: (Date.now() - t0) / 1000,
    note: '浏览器端本地转写，未上传任何音频',
  };
}

async function hasWebGPU() {
  try { return !!navigator.gpu && !!(await navigator.gpu.requestAdapter()); }
  catch { return false; }
}

export async function transcribeApi(file, cfg, onStatus) {
  /* OpenAI 兼容 /audio/transcriptions。浏览器直连需注意目标服务是否允许跨域。 */
  const url = (cfg.baseUrl || 'https://ark.cn-beijing.volces.com/api/v3').replace(/\/$/, '')
            + (cfg.asrPath || '/audio/transcriptions');
  onStatus?.('调用云端语音识别…');
  const fd = new FormData();
  fd.append('file', file, file.name);
  fd.append('model', cfg.asrModel || 'doubao-seed-asr-250815');
  if (cfg.language) fd.append('language', cfg.language);
  fd.append('response_format', 'verbose_json');
  const r = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${cfg.apiKey}` }, body: fd });
  if (!r.ok) throw new Error(`ASR 接口 ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const j = await r.json();
  const segs = (j.segments || []).map(s => ({ start: Number(s.start || 0), end: Number(s.end || 0), text: String(s.text || '').trim() }))
             .filter(s => s.text);
  if (!segs.length && j.text) {
    const texts = splitSentencesPlain(j.text);
    const step = (Number(j.duration) || texts.length) / Math.max(1, texts.length);
    texts.forEach((t, i) => segs.push({ start: i * step, end: (i + 1) * step, text: t }));
  }
  return { engine: `api(${cfg.asrModel || 'asr'})`, language: j.language || cfg.language || 'en',
           duration: Number(j.duration || 0), segments: segs,
           text: j.text || segs.map(s => s.text).join(' '), note: '' };
}

/* 手动粘贴原文 → 合成 segments。没有时间戳也能用策略 1（口播题号），
   没有时间戳时策略 2/3 退化为按句平均分配，仍能保证每题都有内容。 */
export function segmentsFromText(text, targetCount = 0) {
  const t = String(text || '').trim();
  if (!t) return [];
  /* 优先按口播题号标记切（lookahead 全平台支持，与 lookbehind 不同） */
  const parts = t.split(/(?=(?:question|number|no\.?)\s*(?:\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)\b)/i)
                 .map(s => s.trim()).filter(Boolean);
  const useParts = parts.length >= 2 ? parts
                 : splitSentencesPlain(t);
  const step = 3;                                    // 合成时间轴，仅用于排序与切分
  return useParts.map((s, i) => ({ start: i * step, end: (i + 1) * step - 0.1, text: s }));
}
