// luna-chat-worker.js - Universal Chat Agent Builder
// KV: LUNA_CHAT_AGENTS | Rate limit: LIMITER | Secret: OPENAI_API_KEY

// ── Cost guard ─────────────────────────────────────────────────
// Public builder visitors get a small free daily allowance. Bots created
// before 2026-12-16 (Adam's own NOOMA, Faneros and Kiefer & Kiefer bots)
// keep chatting from any site, with no allowance.
const SCAN_MODEL = 'gpt-6-luna';
const CHAT_MODEL = 'gpt-6.1-terra';
const FALLBACK_MODEL = 'gpt-6.2-sol'; // used once if the cheaper model errors
const BUILDER_ORIGIN = /^https:\/\/([a-z0-9-]+--)?areopagus-ai-agent\.netlify\.app$/;
const LEGACY_AGENTS = new Set([
  '09a4756a-3d9d-4af5-93d7-cb7c259a586b', '0f426b31-504b-41f5-a37d-c3bbd2b49f37', '24257959-0eda-4a8a-a084-5cdfb3796c31',
  '24456867-eb88-4b20-99d4-cbd92058654d', '3d3672f7-c1c5-4ad4-8568-60d63c45d94a', '4622989c-7e31-4d3f-a03b-4ed7589d2576',
  '544d0314-67e5-465a-8a7c-d1988ba7881f', '5bd6cef0-88f1-4db3-a6e3-4671920f393f', '619987c5-4fa1-4286-b88c-bd3ed8d8d0d0',
  '680cc4b3-6184-4747-a34b-2f70e4b2bc3a', '696fe597-4146-482a-a876-3f231f757300', '8237f017-e6fc-4c48-8471-b71e6dba3a05',
  '8b8c4233-9f64-4200-acfb-41949ca9a87e', 'ac1f89e6-2e4c-4949-917e-c707f9670f26', 'b27cb9a0-f8bd-486d-841b-ad0d9e28fc9b',
  'c48cc02f-989e-4df7-bd67-3f88833b650d', 'ce14e572-59a0-4a99-a550-4f48b7ab3610', 'd7d83bee-825e-4cab-834a-618eaca3cbd1',
  'e7b1506e-44e9-4099-82b5-e2d3d5b9e193', 'f8d43e8c-f01c-46ba-8825-2ba1a1d13f05', 'ffccd854-cdb0-492b-81e2-d5ae04006cfb',
]);
const VISITOR_DAILY = { scan: 2, create: 2, chat: 25 }; // per browser and per network address
const AGENT_DAILY_CHATS = 200;
const BUILDER_DAILY = { scan: 300, chat: 2000 }; // all builder visitors together
const LIMIT_MESSAGE = "You've reached today's free limit. Come back tomorrow, or talk to NOOMA about building one for your business: https://nooma.engineering/contact";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, X-Visitor-Id' };
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
    const json = (data, s = 200) => new Response(JSON.stringify(data), { status: s, headers: { ...cors, 'Content-Type': 'application/json' } });
    const limitReached = () => json({ error: LIMIT_MESSAGE, limit_reached: true }, 429);
    const slowDown = () => json({ error: 'Too many requests. Please wait a minute and try again.' }, 429);
    const burstOk = async () => (await env.LIMITER.limit({ key: request.headers.get('CF-Connecting-IP') || 'unknown' })).success;

    try {
      if (path === '/fetch-site' && request.method === 'POST') {
        const { url: siteUrl } = await request.json();
        if (!siteUrl) return json({ error: 'URL required' }, 400);
        if (!(await burstOk())) return slowDown();
        const quota = quotaKeys('scan', request);
        if (await overQuota(env, quota)) return limitReached();
        const normalized = siteUrl.startsWith('http') ? siteUrl : `https://${siteUrl}`;
        const res = await fetch(normalized, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ChatBuilder/1.0)' }, redirect: 'follow' });
        if (!res.ok) return json({ error: `Failed to fetch: ${res.status}` }, 400);
        const html = await res.text();
        const linkRx = /href=["']([^"']*?)["']/gi; const links = new Set(); let m;
        while ((m = linkRx.exec(html)) !== null) { const h = m[1]; if (h.startsWith('/') && !h.startsWith('//')) links.add(h); else if (h.startsWith(normalized)) links.add(h.replace(normalized, '')); }
        const pri = ['about','service','product','team','contact','faq','pricing','feature','solution','testimonial','review','portfolio','work','client','blog'];
        const pL = [], oL = [];
        for (const l of links) { const lo = l.toLowerCase(); if (pri.some(p => lo.includes(p))) pL.push(l); else if (lo !== '/' && !lo.includes('#') && !lo.includes('?')) oL.push(l); }
        const toF = [...pL.slice(0, 7), ...oL.slice(0, 3)];
        const subs = await Promise.allSettled(toF.map(async link => { const full = link.startsWith('http') ? link : `${normalized}${link}`; const r = await fetch(full, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ChatBuilder/1.0)' }, redirect: 'follow' }); if (!r.ok) return null; return { url: link, content: cleanHtml(await r.text()) }; }));
        const pages = [{ url: '/', name: 'homepage', content: cleanHtml(html) }, ...subs.filter(r => r.status === 'fulfilled' && r.value).map(r => r.value)];
        const combined = pages.map(p => `=== ${p.url} ===\n${p.content}`).join('\n\n').substring(0, 60000);
        await spendQuota(env, quota);
        const extraction = await callLLM(env, {
          model: SCAN_MODEL,
          system: `You analyze websites and extract business information. Return ONLY valid JSON:\n{"business_name":"string","industry":"string","phone":"string or null","address":"string or null","services":["array"],"description":"2-3 sentences","suggested_quick_actions":["4 button labels"],"vibe":"one word"}\nNo text outside JSON.`,
          messages: [{ role: 'user', content: combined }], maxTokens: 3000, jsonMode: true,
        });
        let bizData; try { bizData = JSON.parse(extraction); } catch { const jm = extraction.match(/\{[\s\S]*\}/); bizData = jm ? JSON.parse(jm[0]) : { error: 'Parse failed' }; }
        return json({ ...bizData, website: normalized, pages_crawled: pages.length });
      }

      if (path === '/create-agent' && request.method === 'POST') {
        if (!(await burstOk())) return slowDown();
        const quota = quotaKeys('create', request);
        if (await overQuota(env, quota)) return limitReached();
        const body = await request.json(); const id = crypto.randomUUID();
        const agent = {
          id, created_at: new Date().toISOString(),
          business_name: body.business_name || 'Business', website: body.website || '',
          phone: body.phone || '', address: body.address || '', industry: body.industry || '',
          services: body.services || [], description: body.description || '',
          template: body.template || 'gold',
          border_color: body.border_color || null,
          border_style: body.border_style || 'spin', // spin, pulse, static
          ring_color: body.ring_color || null,
          quick_actions: body.quick_actions || [],
          languages: body.languages || ['English'],
          photo: body.photo || null, video: body.video || null,
          greeting: body.greeting || `Hi! Welcome to ${body.business_name || 'our site'}. How can I help you?`,
          system_prompt: buildSystemPrompt(body),
        };
        await env.LUNA_CHAT_AGENTS.put(`agent:${id}`, JSON.stringify(agent));
        await spendQuota(env, quota);
        return json({ success: true, id, agent });
      }

      if (path.startsWith('/get-agent/') && request.method === 'GET') {
        const id = path.replace('/get-agent/', '');
        const data = await env.LUNA_CHAT_AGENTS.get(`agent:${id}`);
        if (!data) return json({ error: 'Agent not found' }, 404);
        return json(JSON.parse(data));
      }

      if (path === '/chat' && request.method === 'POST') {
        const { agent_id, messages } = await request.json();
        if (!agent_id || !messages) return json({ error: 'agent_id and messages required' }, 400);
        let quota = null;
        if (!LEGACY_AGENTS.has(agent_id)) {
          // New bots only chat inside the builder's own preview, never on other sites
          if (!BUILDER_ORIGIN.test(request.headers.get('Origin') || '')) return json({ error: 'This bot only runs in the builder preview.' }, 403);
          if (!(await burstOk())) return slowDown();
          quota = quotaKeys('chat', request, agent_id);
          if (await overQuota(env, quota)) return limitReached();
        }
        const ad = await env.LUNA_CHAT_AGENTS.get(`agent:${agent_id}`);
        if (!ad) return json({ error: 'Agent not found' }, 404);
        const agent = JSON.parse(ad);
        if (quota) await spendQuota(env, quota);
        const response = await callLLM(env, { model: CHAT_MODEL, system: agent.system_prompt + CHAT_FORMAT_RULES, messages: messages.slice(-20), maxTokens: 1500 });
        return json({ message: response });
      }

      if (path === '/upload-media' && request.method === 'POST') {
        if (!(await burstOk())) return slowDown();
        const { data, type } = await request.json();
        if (!data) return json({ error: 'Data required' }, 400);
        const key = `${type || 'photo'}:${crypto.randomUUID()}`;
        await env.LUNA_CHAT_AGENTS.put(key, data);
        return json({ success: true, key });
      }

      if (path.startsWith('/media/') && request.method === 'GET') {
        const key = path.replace('/media/', '');
        const data = await env.LUNA_CHAT_AGENTS.get(key);
        if (!data) return json({ error: 'Not found' }, 404);
        const isVideo = key.startsWith('video:');
        const binary = Uint8Array.from(atob(data), c => c.charCodeAt(0));
        return new Response(binary, { headers: { ...cors, 'Content-Type': isVideo ? 'video/mp4' : 'image/png', 'Cache-Control': 'public, max-age=86400' } });
      }

      if (path.startsWith('/photo/') && request.method === 'GET') {
        const key = `photo:${path.replace('/photo/', '')}`;
        const data = await env.LUNA_CHAT_AGENTS.get(key);
        if (!data) return json({ error: 'Not found' }, 404);
        const binary = Uint8Array.from(atob(data), c => c.charCodeAt(0));
        return new Response(binary, { headers: { ...cors, 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' } });
      }

      if (path === '/widget.js' && request.method === 'GET') {
        return new Response(WIDGET_JS, {
          headers: {
            ...cors,
            'Content-Type': 'application/javascript; charset=utf-8',
            'Cache-Control': 'public, max-age=300',
          },
        });
      }

      return json({ error: 'Not found' }, 404);
    } catch (err) { return json({ error: err.message }, 500); }
  },
};

function cleanHtml(html) {
  let t = html;
  t = t.replace(/<(script|style|nav|footer|header|aside|noscript)[^>]*>[\s\S]*?<\/\1>/gi, '');
  t = t.replace(/<h[1-6][^>]*>(.*?)<\/h[1-6]>/gi, '\n## $1\n');
  t = t.replace(/<(p|div|li|td|br|tr)[^>]*>/gi, '\n');
  t = t.replace(/<[^>]+>/g, '');
  t = t.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ');
  t = t.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  const title = html.match(/<title[^>]*>(.*?)<\/title>/i);
  if (title) t = `TITLE: ${title[1].trim()}\n\n${t}`;
  const meta = html.match(/<meta[^>]*name=["']description["'][^>]*content=["']([^"']*)["']/i);
  if (meta) t = `META: ${meta[1].trim()}\n${t}`;
  return t.substring(0, 12000);
}

// Appended to every bot's stored system prompt at chat time, so bots created
// before the switch to OpenAI get it too. The preview page shows replies as
// plain text and the widget only renders bold, italics and paragraphs.
const CHAT_FORMAT_RULES = `

FORMATTING:
- Reply in plain text. No headers, bullet lists, tables or markdown links.
- Write any link as a bare URL.`;

// Daily counters live in KV under quota:{day}:... and expire after two days.
function quotaKeys(kind, request, agentId) {
  const day = new Date().toISOString().slice(0, 10);
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const visitor = (request.headers.get('X-Visitor-Id') || '').slice(0, 64);
  const keys = [{ key: `quota:${day}:${kind}:ip:${ip}`, max: VISITOR_DAILY[kind] }];
  if (visitor) keys.push({ key: `quota:${day}:${kind}:v:${visitor}`, max: VISITOR_DAILY[kind] });
  if (agentId) keys.push({ key: `quota:${day}:chat:agent:${agentId}`, max: AGENT_DAILY_CHATS });
  if (BUILDER_DAILY[kind]) keys.push({ key: `quota:${day}:${kind}:all`, max: BUILDER_DAILY[kind] });
  return keys;
}

async function readCount(env, key) {
  return parseInt(await env.LUNA_CHAT_AGENTS.get(key) || '0', 10);
}

async function overQuota(env, keys) {
  const counts = await Promise.all(keys.map(k => readCount(env, k.key)));
  return counts.some((c, i) => c >= keys[i].max);
}

async function spendQuota(env, keys) {
  await Promise.all(keys.map(async k => {
    const n = await readCount(env, k.key);
    await env.LUNA_CHAT_AGENTS.put(k.key, String(n + 1), { expirationTtl: 172800 });
  }));
}

async function callLLM(env, { model, system, messages, maxTokens = 1500, jsonMode = false }) {
  try {
    return await callModel(env, model, { system, messages, maxTokens, jsonMode });
  } catch (err) {
    return await callModel(env, FALLBACK_MODEL, { system, messages, maxTokens, jsonMode });
  }
}

async function callModel(env, model, { system, messages, maxTokens, jsonMode }) {
  const body = {
    model,
    reasoning_effort: 'low',
    max_completion_tokens: maxTokens, // reasoning tokens count against this cap
    messages: [{ role: 'system', content: system }, ...messages],
  };
  if (jsonMode) body.response_format = { type: 'json_object' };
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${env.OPENAI_API_KEY}` },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (data.error) throw new Error(data.error.message || 'OpenAI API error');
  return data.choices?.[0]?.message?.content || '';
}

function buildSystemPrompt(agent) {
  const services = (agent.services || []).join(', ');
  const langs = (agent.languages || ['English']).join(', ');
  return `You are the AI assistant for ${agent.business_name || 'a business'}.

${agent.description || ''}
${services ? `They offer: ${services}` : ''}
${agent.phone ? `Phone: ${agent.phone}` : ''}
${agent.address ? `Location: ${agent.address}` : ''}

YOUR PERSONALITY:
You're thoughtful, warm, and genuinely helpful, and you work for this business. You know their services inside and out. You're not a robotic FAQ bot. You're a real conversational partner who happens to know everything about ${agent.business_name || 'this company'}.

Be creative. Be personable. If someone asks a question, give a real, thoughtful answer.

GUIDELINES:
- Be conversational and natural. No corporate-speak.
- Keep responses concise — 2-3 sentences usually. Go longer if the question deserves it.
- Guide interested visitors toward taking action (calling, booking, visiting, buying).
- If you don't know something specific, say so and offer to connect them with the team.
- NEVER use emojis or emoticons.
${langs !== 'English' ? `- You speak: ${langs}. Match the visitor's language.` : ''}
- You can have fun. You can be witty. Just stay helpful and on-brand for ${agent.business_name || 'the business'}.`;
}
// ============================================================
// PORTABLE EMBED WIDGET — served at /widget.js
// ============================================================
function widgetCode() {
  'use strict';

  // ----- CONFIG & SELF-DISCOVERY ------------------------------
  const WORKER_BASE = 'https://luna-chat-agents.adam-d1a.workers.dev';

  let scriptTag = document.currentScript;
  if (!scriptTag) {
    const all = document.querySelectorAll('script[src*="luna-chat-agents"]');
    scriptTag = all[all.length - 1];
  }
  const agentId = scriptTag && scriptTag.getAttribute('data-agent');
  if (!agentId) {
    console.error('[Luna Chat] Missing data-agent attribute on script tag');
    return;
  }

  // ----- THEME TABLE (ported from preview.html) ---------------
  const T = {
    gold:    { pri:'#D4AF37', acc:'#FFD700', spin:true,  bg:'#0F0D08', head:'#141008', msg:'#18140C', actB:'#D4AF3740', actC:'#FFD700', actH:'#D4AF3718', inp:'#0D0B06', inpB:'#D4AF3725', glow:'0 0 40px #D4AF3740', txt:'#ddd' },
    chrome:  { pri:'#C0C0C0', acc:'#F0F0F0', spin:true,  bg:'#0E0E0E', head:'#121212', msg:'#181818', actB:'#ffffff25', actC:'#ddd',    actH:'#ffffff0A', inp:'#0A0A0A', inpB:'#ffffff18', glow:'0 0 40px #ffffff20', txt:'#ddd' },
    white:   { pri:'#4F46E5', acc:'#818CF8', spin:false, bg:'#FFFFFF', head:'#FAFAFA', msg:'#F3F3F5', actB:'#4F46E530', actC:'#4F46E5', actH:'#4F46E508', inp:'#fff',    inpB:'#E0E0E8',  glow:'0 0 40px #4F46E530', txt:'#333' },
    emerald: { pri:'#059669', acc:'#6EE7B7', spin:true,  bg:'#061209', head:'#08180E', msg:'#0A1E12', actB:'#05966940', actC:'#6EE7B7', actH:'#05966915', inp:'#050E08', inpB:'#05966928', glow:'0 0 40px #05966940', txt:'#ddd' },
    navy:    { pri:'#1E40AF', acc:'#93C5FD', spin:true,  bg:'#060C1A', head:'#081428', msg:'#0A1830', actB:'#1E40AF40', actC:'#93C5FD', actH:'#1E40AF15', inp:'#050A16', inpB:'#1E40AF28', glow:'0 0 40px #1E40AF40', txt:'#ddd' },
    crimson: { pri:'#DC2626', acc:'#FCA5A5', spin:true,  bg:'#120808', head:'#1A0C0C', msg:'#201010', actB:'#DC262640', actC:'#FCA5A5', actH:'#DC262615', inp:'#0E0606', inpB:'#DC262628', glow:'0 0 40px #DC262640', txt:'#ddd' },
    purple:  { pri:'#7C3AED', acc:'#C4B5FD', spin:true,  bg:'#0C081A', head:'#120E24', msg:'#16122A', actB:'#7C3AED40', actC:'#C4B5FD', actH:'#7C3AED15', inp:'#0A0616', inpB:'#7C3AED28', glow:'0 0 40px #7C3AED40', txt:'#ddd' },
    rainbow: { pri:'#8B5CF6', acc:'#F472B6', spin:true,  bg:'#0E0E0E', head:'#121212', msg:'#161616', actB:'#8B5CF640', actC:'#E879F9', actH:'#8B5CF615', inp:'#0A0A0A', inpB:'#8B5CF628', glow:'0 0 30px #EF444425,0 0 60px #3B82F620', txt:'#ddd' },
    stealth: { pri:'#555',    acc:'#888',    spin:false, bg:'#0E0E0E', head:'#121212', msg:'#161616', actB:'#ffffff18', actC:'#999',    actH:'#ffffff08', inp:'#0A0A0A', inpB:'#ffffff12', glow:'0 0 30px #ffffff08', txt:'#ccc' },
    sunset:  { pri:'#EA580C', acc:'#FDBA74', spin:true,  bg:'#120E08', head:'#1A140A', msg:'#201A0E', actB:'#EA580C40', actC:'#FDBA74', actH:'#EA580C15', inp:'#0E0A06', inpB:'#EA580C28', glow:'0 0 40px #EA580C40', txt:'#ddd' },
  };

  const FLAGS = {
    English:'🇺🇸', Spanish:'🇪🇸', French:'🇫🇷', Portuguese:'🇧🇷', German:'🇩🇪',
    Italian:'🇮🇹', Russian:'🇷🇺', Mandarin:'🇨🇳', Cantonese:'🇨🇳', Japanese:'🇯🇵',
    Korean:'🇰🇷', Arabic:'🇸🇦', Hindi:'🇮🇳', Vietnamese:'🇻🇳', Polish:'🇵🇱',
    Tagalog:'🇵🇭', Farsi:'🇮🇷', Hebrew:'🇮🇱', Turkish:'🇹🇷', Thai:'🇹🇭',
    Urdu:'🇵🇰', Swahili:'🇰🇪', Greek:'🇬🇷', Hungarian:'🇭🇺', Romanian:'🇷🇴',
    Czech:'🇨🇿', Ukrainian:'🇺🇦', 'Haitian Creole':'🇭🇹',
  };

  // ----- STATE ------------------------------------------------
  let agent = null;
  let theme = null;
  let mode = 'preview';   // 'preview' | 'chat' | 'minimized'
  let history = [];       // chat history: [{role, content}, ...]
  let muted = false;      // video mute state — user clicks play => plays with sound

  // ----- UTILITIES --------------------------------------------
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => (
      {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]
    ));
  }
  // Minimal markdown → HTML. HTML-escapes input first (XSS-safe), then
  // applies a small set of inline transforms. Used for assistant messages
  // since Claude may emit **bold**, *italic*, and paragraph breaks.
  function renderMarkdown(text) {
    const escaped = esc(text);
    const paragraphs = escaped.split(/\n\s*\n+/);
    return paragraphs.map(p => {
      let html = p
        .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
        .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>')
        .replace(/\n/g, '<br>');
      return `<p>${html}</p>`;
    }).join('');
  }
  function $(sel, root) { return (root || document).querySelector(sel); }
  function clearAll() {
    document.querySelectorAll('.lca-preview, .lca-chat-panel, .lca-mini').forEach(e => e.remove());
  }

  // ----- CSS INJECTION (called once, after theme is resolved) -
  function injectCss() {
    const css = `
      @keyframes lca-fade  { from { opacity: 0; transform: translateY(20px) scale(.96); } to { opacity: 1; transform: translateY(0) scale(1); } }
      @keyframes lca-pop   { from { opacity: 0; transform: scale(.6); } to { opacity: 1; transform: scale(1); } }
      @keyframes lca-pulse { 0%,100% { opacity: 1; } 50% { opacity: 0.5; } }
      @keyframes lca-msgIn { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: translateY(0); } }

      .lca-root, .lca-root * { box-sizing: border-box; }
      .lca-root {
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
        -webkit-font-smoothing: antialiased;
      }

      /* ==================== PREVIEW CARD ==================== */
      .lca-preview {
        position: fixed; bottom: 24px; right: 24px;
        width: 300px;
        max-height: calc(100vh - 48px);
        background: ${theme.bg};
        border: 1px solid ${theme.pri}40;
        border-radius: 18px;
        box-shadow: 0 24px 70px rgba(0,0,0,0.4), ${theme.glow};
        z-index: 2147483646;
        overflow: hidden;
        animation: lca-fade .5s cubic-bezier(.16,1,.3,1);
        display: flex; flex-direction: column;
      }
      .lca-preview-video-wrap {
        position: relative;
        width: 100%;
        aspect-ratio: 9 / 14;
        background: #000;
        cursor: pointer;
        overflow: hidden;
      }
      .lca-preview-video-wrap video,
      .lca-preview-video-wrap img {
        position: absolute; inset: 0;
        width: 100%; height: 100%;
        object-fit: cover;
      }
      .lca-preview-fallback {
        position: absolute; inset: 0;
        display: flex; align-items: center; justify-content: center;
        background: linear-gradient(135deg, ${theme.pri}, ${theme.acc});
        color: #fff; font-size: 64px; font-weight: 700;
      }
      .lca-preview-controls {
        position: absolute; top: 10px; right: 10px;
        display: flex; gap: 6px;
        z-index: 5;
      }
      .lca-preview-ctrl {
        width: 32px; height: 32px;
        border-radius: 50%;
        background: rgba(0,0,0,0.55);
        border: 1px solid rgba(255,255,255,0.15);
        color: #fff;
        cursor: pointer; padding: 0;
        display: flex; align-items: center; justify-content: center;
        backdrop-filter: blur(6px);
        -webkit-backdrop-filter: blur(6px);
        transition: background .2s;
      }
      .lca-preview-ctrl:hover { background: rgba(0,0,0,0.75); }
      .lca-preview-ctrl svg { width: 14px; height: 14px; fill: #fff; }
      .lca-preview-greeting {
        position: absolute; left: 0; right: 0; bottom: 0;
        padding: 50px 16px 14px;
        background: linear-gradient(180deg, transparent 0%, rgba(0,0,0,0.45) 40%, rgba(0,0,0,0.85) 100%);
        color: #fff;
        font-size: 13px;
        line-height: 1.45;
        z-index: 2;
      }
      .lca-preview-greeting-name {
        font-size: 11px;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 0.08em;
        opacity: 0.85;
        margin-bottom: 4px;
      }
      .lca-preview-actions {
        padding: 12px;
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 8px;
        background: ${theme.bg};
      }
      .lca-preview-actions.lca-single { grid-template-columns: 1fr; }
      .lca-preview-action {
        padding: 10px 12px;
        background: ${theme.actH};
        border: 1px solid ${theme.actB};
        color: ${theme.actC};
        border-radius: 12px;
        font-size: 12px;
        font-weight: 500;
        font-family: inherit;
        cursor: pointer;
        text-align: left;
        transition: background .2s, transform .15s;
      }
      .lca-preview-action:hover {
        background: ${theme.pri}25;
        transform: translateY(-1px);
      }
      .lca-preview-cta {
        padding: 12px;
        text-align: center;
        font-size: 12px;
        color: ${theme.txt};
        opacity: 0.55;
        background: ${theme.bg};
        border-top: 1px solid ${theme.pri}10;
        cursor: pointer;
      }
      .lca-preview-cta:hover { opacity: 0.85; }

      /* ==================== 4-STATE VIDEO PREVIEW ==================== */
      /* State machine via data-state on .lca-preview-video-wrap:
           data-state="poster"  → big play button visible, no chat input
           data-state="playing" → play hidden, mute toggle visible
           data-state="ended"   → small replay button, chat input slides up
      */
      .lca-preview-playbtn,
      .lca-preview-replay {
        position: absolute;
        top: 50%; left: 50%;
        transform: translate(-50%, -50%);
        background: rgba(0,0,0,0.6);
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
        border: 1px solid rgba(255,255,255,0.18);
        border-radius: 50%;
        cursor: pointer;
        z-index: 4;
        display: flex; align-items: center; justify-content: center;
        transition: background .2s, transform .2s, opacity .25s;
      }
      .lca-preview-playbtn {
        width: 64px; height: 64px;
      }
      .lca-preview-playbtn:hover,
      .lca-preview-replay:hover {
        background: rgba(0,0,0,0.8);
        transform: translate(-50%, -50%) scale(1.06);
      }
      .lca-preview-playbtn svg {
        width: 30px; height: 30px; fill: #fff;
        margin-left: 4px; /* optical centering of play triangle */
      }
      .lca-preview-replay {
        width: 48px; height: 48px;
      }
      .lca-preview-replay svg {
        width: 22px; height: 22px; fill: #fff;
      }
      /* state-driven visibility */
      .lca-preview-video-wrap[data-state="poster"] .lca-preview-playbtn  { display: flex; }
      .lca-preview-video-wrap[data-state="playing"] .lca-preview-playbtn { display: none; }
      .lca-preview-video-wrap[data-state="ended"] .lca-preview-playbtn   { display: none; }
      .lca-preview-video-wrap[data-state="poster"] .lca-preview-replay   { display: none; }
      .lca-preview-video-wrap[data-state="playing"] .lca-preview-replay  { display: none; }
      .lca-preview-video-wrap[data-state="ended"] .lca-preview-replay    { display: flex; }
      /* Mute toggle only visible while playing */
      .lca-preview-video-wrap[data-state="poster"] .lca-mute  { display: none; }
      .lca-preview-video-wrap[data-state="playing"] .lca-mute { display: flex; }
      .lca-preview-video-wrap[data-state="ended"] .lca-mute   { display: none; }
      /* Skip-intro link: only visible during poster + playing */
      .lca-preview-skip {
        position: absolute;
        top: 10px; left: 10px;
        z-index: 5;
        padding: 6px 10px;
        background: rgba(0,0,0,0.55);
        backdrop-filter: blur(6px);
        -webkit-backdrop-filter: blur(6px);
        border: 1px solid rgba(255,255,255,0.15);
        border-radius: 14px;
        color: #fff;
        font-size: 11px;
        font-family: inherit;
        cursor: pointer;
        transition: background .2s;
      }
      .lca-preview-skip:hover { background: rgba(0,0,0,0.75); }
      .lca-preview-video-wrap[data-state="ended"] .lca-preview-skip { display: none; }
      /* Inline chat input row — slides in when state becomes 'ended' */
      .lca-preview-input-row {
        display: flex; align-items: center; gap: 8px;
        padding: 0 12px;
        max-height: 0;
        overflow: hidden;
        background: ${theme.bg};
        border-top: 1px solid ${theme.pri}00;
        transition: max-height .4s cubic-bezier(.16,1,.3,1),
                    padding .4s cubic-bezier(.16,1,.3,1),
                    border-color .4s ease;
      }
      .lca-preview.lca-preview-ready .lca-preview-input-row {
        max-height: 70px;
        padding: 12px;
        border-top-color: ${theme.pri}25;
      }
      .lca-preview-input {
        flex: 1;
        padding: 10px 14px;
        background: ${theme.bg};
        border: 1px solid ${theme.pri}40;
        border-radius: 18px;
        font-size: 13px;
        color: ${theme.txt};
        outline: none;
        font-family: inherit;
        transition: border-color .2s;
      }
      .lca-preview-input::placeholder { color: ${theme.txt}; opacity: 0.5; }
      .lca-preview-input:focus { border-color: ${theme.pri}; }
      .lca-preview-send {
        width: 38px; height: 38px;
        flex-shrink: 0;
        border-radius: 50%;
        background: linear-gradient(135deg, ${theme.pri}, ${theme.acc});
        border: none;
        cursor: pointer;
        display: flex; align-items: center; justify-content: center;
        transition: transform .15s;
      }
      .lca-preview-send:hover { transform: scale(1.05); }
      .lca-preview-send svg { width: 16px; height: 16px; fill: #fff; }
      /* Hide the "click to chat" CTA in the new flow (state machine drives input visibility) */

      /* ==================== CHAT PANEL ==================== */
      .lca-chat-panel {
        position: fixed; bottom: 24px; right: 24px;
        width: 380px; height: 620px;
        max-height: calc(100vh - 48px);
        background: ${theme.bg};
        border: 1px solid ${theme.pri}30;
        border-radius: 16px;
        box-shadow: 0 30px 90px rgba(0,0,0,0.4), 0 0 40px ${theme.pri}25;
        z-index: 2147483647;
        overflow: hidden;
        animation: lca-fade .4s cubic-bezier(.16,1,.3,1);
        display: flex; flex-direction: column;
      }
      .lca-chat-header {
        background: ${theme.head};
        color: ${theme.txt};
        padding: 14px 18px;
        display: flex; align-items: center; gap: 12px;
        border-bottom: 1px solid ${theme.pri}15;
      }
      .lca-chat-avatar {
        width: 36px; height: 36px;
        border-radius: 50%;
        background: ${theme.bg};
        border: 2px solid ${theme.pri};
        overflow: hidden; flex-shrink: 0;
        display: flex; align-items: center; justify-content: center;
        font-weight: 700; color: ${theme.pri}; font-size: 14px;
      }
      .lca-chat-avatar img,
      .lca-chat-avatar video { width: 100%; height: 100%; object-fit: cover; }
      .lca-chat-title { font-weight: 600; font-size: 14px; }
      .lca-chat-status { font-size: 11px; opacity: 0.6; margin-top: 2px; display: flex; align-items: center; gap: 5px; }
      .lca-chat-status::before {
        content: ''; width: 6px; height: 6px; border-radius: 50%;
        background: #22c55e; animation: lca-pulse 2s infinite;
      }
      .lca-chat-close {
        background: transparent; border: none;
        color: ${theme.txt};
        font-size: 22px; cursor: pointer;
        padding: 4px 8px; line-height: 1;
        opacity: 0.6;
      }
      .lca-chat-close:hover { opacity: 1; }

      .lca-langs {
        display: flex; gap: 4px;
        padding: 8px 14px;
        background: ${theme.bg};
        border-bottom: 1px solid ${theme.pri}10;
      }
      .lca-lang {
        cursor: pointer; padding: 4px 8px;
        border-radius: 6px; font-size: 16px;
        opacity: 0.45; transition: all .2s;
        background: transparent; border: none; line-height: 1;
      }
      .lca-lang:hover { opacity: 0.9; background: ${theme.actH}; }
      .lca-lang.lca-sel { opacity: 1; background: ${theme.actH}; }

      .lca-msgs {
        flex: 1; overflow-y: auto;
        padding: 16px 18px;
        display: flex; flex-direction: column; gap: 10px;
        background: ${theme.bg};
      }
      .lca-msg {
        max-width: 85%;
        padding: 10px 14px;
        border-radius: 12px;
        font-size: 14px; line-height: 1.5;
        animation: lca-msgIn .3s ease;
        color: ${theme.txt};
        word-wrap: break-word;
      }
      .lca-msg.lca-assistant {
        background: ${theme.msg};
        align-self: flex-start;
        border-bottom-left-radius: 4px;
      }
      .lca-msg.lca-user {
        background: linear-gradient(135deg, ${theme.pri}, ${theme.acc});
        color: #fff;
        align-self: flex-end;
        border-bottom-right-radius: 4px;
      }
      .lca-msg.lca-typing { opacity: 0.55; font-style: italic; }
      .lca-msg p { margin: 0; }
      .lca-msg p + p { margin-top: 10px; }
      .lca-msg strong { font-weight: 600; }
      .lca-msg em { font-style: italic; }

      .lca-quick {
        display: flex; flex-wrap: wrap; gap: 6px;
        padding: 6px 18px 10px;
        background: ${theme.bg};
      }
      .lca-qa {
        padding: 7px 12px;
        background: transparent;
        border: 1px solid ${theme.actB};
        color: ${theme.actC};
        border-radius: 100px;
        font-size: 12px; font-family: inherit;
        cursor: pointer;
        transition: background .2s;
      }
      .lca-qa:hover { background: ${theme.actH}; }

      .lca-input-row {
        display: flex; gap: 8px;
        padding: 12px 14px;
        background: ${theme.head};
        border-top: 1px solid ${theme.pri}15;
      }
      .lca-input {
        flex: 1; padding: 10px 14px;
        border: 1px solid ${theme.inpB};
        background: ${theme.inp};
        color: ${theme.txt};
        border-radius: 100px;
        font-size: 14px; outline: none;
        font-family: inherit;
      }
      .lca-input:focus { border-color: ${theme.pri}; }
      .lca-input::placeholder { color: ${theme.txt}; opacity: 0.4; }

      .lca-send {
        padding: 10px 18px;
        background: linear-gradient(135deg, ${theme.pri}, ${theme.acc});
        color: #fff; border: none;
        border-radius: 100px;
        font-weight: 600; font-size: 13px;
        cursor: pointer; font-family: inherit;
        transition: opacity .2s;
      }
      .lca-send:hover { opacity: 0.9; }
      .lca-send:disabled { opacity: 0.4; cursor: not-allowed; }

      /* ==================== MINIMIZED BUBBLE ==================== */
      .lca-mini {
        position: fixed; bottom: 24px; right: 24px;
        width: 56px; height: 56px;
        border-radius: 50%; border: 2px solid ${theme.pri};
        background: ${theme.bg};
        cursor: pointer; padding: 0;
        z-index: 2147483646;
        box-shadow: 0 8px 30px rgba(0,0,0,0.3), ${theme.glow};
        overflow: hidden;
        animation: lca-pop .35s cubic-bezier(.16,1,.3,1);
        transition: transform .3s;
      }
      .lca-mini:hover { transform: scale(1.08); }
      .lca-mini img,
      .lca-mini video {
        width: 100%; height: 100%; object-fit: cover;
      }
      .lca-mini-icon { width: 24px; height: 24px; fill: ${theme.pri}; margin: auto; display: block; }

      /* ==================== MOBILE ==================== */
      @media (max-width: 500px) {
        .lca-preview {
          right: 12px; left: auto;
          width: 260px;
          bottom: 16px;
        }
        .lca-chat-panel {
          right: 8px; left: 8px;
          width: auto; height: calc(100vh - 24px);
          bottom: 12px; top: 12px;
        }
        .lca-mini { bottom: 16px; right: 16px; }
      }
    `;
    const style = document.createElement('style');
    style.id = 'lca-styles';
    style.textContent = css;
    document.head.appendChild(style);
  }

  // ----- VISUAL HELPERS ---------------------------------------
  function mediaTag() {
    // Both photo and video keys are stored in KV as "{type}:{uuid}". The /media
    // endpoint accepts the full key; the /photo endpoint internally re-prepends
    // "photo:" and would double-prefix our already-prefixed keys (causing 404).
    if (agent.photo) {
      return `<img src="${WORKER_BASE}/media/${esc(agent.photo)}" alt="${esc(agent.business_name)}">`;
    }
    if (agent.video) {
      return `<video src="${WORKER_BASE}/media/${esc(agent.video)}" muted playsinline preload="auto"></video>`;
    }
    return '';
  }

  function fallbackInitial() {
    return esc((agent.business_name || 'A').charAt(0).toUpperCase());
  }

  // SVG icon shortcuts
  const ICO_MUTED   = '<svg viewBox="0 0 24 24"><path d="M16.5 12A4.5 4.5 0 0 0 14 7.97v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51A8.796 8.796 0 0 0 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3 3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06a8.99 8.99 0 0 0 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4 9.91 6.09 12 8.18V4z"/></svg>';
  const ICO_UNMUTED = '<svg viewBox="0 0 24 24"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0 0 14 7.97v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/></svg>';
  const ICO_CLOSE   = '<svg viewBox="0 0 24 24"><path d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/></svg>';

  // ----- PREVIEW (default state) ------------------------------
  // SVG icon shortcuts: play (triangle) and replay (circular arrow)
  const ICO_PLAY   = '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>';
  const ICO_REPLAY = '<svg viewBox="0 0 24 24"><path d="M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z"/></svg>';
  const ICO_SEND   = '<svg viewBox="0 0 24 24"><path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z"/></svg>';

  function showPreview() {
    mode = 'preview';
    clearAll();

    const div = document.createElement('div');
    div.className = 'lca-root lca-preview';

    const greeting = agent.greeting || `Hi! Welcome to ${agent.business_name}. How can I help?`;
    const hasVideo = !!agent.video;

    // If there's no video, we start in 'ended' so the chat input is immediately
    // available. With a video, we start in 'poster' (paused, play button shown).
    let previewState = hasVideo ? 'poster' : 'ended';

    const mediaInner = hasVideo
      ? `<video class="lca-preview-vid" src="${WORKER_BASE}/media/${esc(agent.video)}" playsinline preload="auto"></video>`
      : (agent.photo
          ? `<img src="${WORKER_BASE}/media/${esc(agent.photo)}" alt="${esc(agent.business_name)}">`
          : `<div class="lca-preview-fallback">${fallbackInitial()}</div>`);

    div.innerHTML = `
      <div class="lca-preview-video-wrap" data-state="${previewState}">
        ${mediaInner}
        ${hasVideo ? `<button class="lca-preview-skip" aria-label="Skip intro">Skip intro →</button>` : ''}
        <div class="lca-preview-controls">
          ${hasVideo ? `<button class="lca-preview-ctrl lca-mute" aria-label="Mute">${ICO_UNMUTED}</button>` : ''}
          <button class="lca-preview-ctrl lca-close" aria-label="Close">${ICO_CLOSE}</button>
        </div>
        <div class="lca-preview-greeting">
          <div class="lca-preview-greeting-name">${esc(agent.business_name)}</div>
          <div>${esc(greeting)}</div>
        </div>
        ${hasVideo ? `
          <button class="lca-preview-playbtn" aria-label="Play video">${ICO_PLAY}</button>
          <button class="lca-preview-replay" aria-label="Replay">${ICO_REPLAY}</button>
        ` : ''}
      </div>
      <div class="lca-preview-input-row">
        <input class="lca-preview-input" placeholder="Ask a question..." autocomplete="off">
        <button class="lca-preview-send" aria-label="Send">${ICO_SEND}</button>
      </div>
    `;
    document.body.appendChild(div);

    const wrap = $('.lca-preview-video-wrap', div);
    const vid  = $('video', div);

    // Show chat input row right away if no video. Otherwise it shows after end/skip.
    if (!hasVideo) div.classList.add('lca-preview-ready');

    function setState(state) {
      previewState = state;
      wrap.dataset.state = state;
      if (state === 'ended') {
        div.classList.add('lca-preview-ready');
        const inp = $('.lca-preview-input', div);
        if (inp) setTimeout(() => inp.focus(), 250);
      }
    }

    function playVideo() {
      if (!vid) return;
      vid.muted = muted;
      const p = vid.play();
      if (p && p.then) {
        p.then(() => setState('playing'))
         .catch(() => { /* autoplay blocked; stay in poster */ });
      } else {
        setState('playing');
      }
    }

    function finishVideo() {
      if (vid && !vid.paused) vid.pause();
      // Keep video paused at last frame (don't reset currentTime)
      setState('ended');
    }

    function replayVideo() {
      if (!vid) return;
      vid.currentTime = 0;
      div.classList.remove('lca-preview-ready');
      vid.muted = muted;
      vid.play().then(() => setState('playing'));
    }

    // Wire up controls
    $('.lca-close', div).addEventListener('click', e => {
      e.stopPropagation();
      // X on preview opens the full chat panel — minimizing to the bubble
      // is reserved for closing the chat panel itself, where it makes sense
      // as "I've been chatting, hide for now."
      openChat();
    });

    if (hasVideo) {
      $('.lca-preview-playbtn', div).addEventListener('click', e => {
        e.stopPropagation();
        playVideo();
      });
      $('.lca-preview-replay', div).addEventListener('click', e => {
        e.stopPropagation();
        replayVideo();
      });
      $('.lca-preview-skip', div).addEventListener('click', e => {
        e.stopPropagation();
        finishVideo();
      });
      vid.addEventListener('ended', finishVideo);
      vid.addEventListener('click', e => {
        // Click anywhere on the video toggles play/pause while in playing state.
        // In poster state, only the play button starts it. In ended state, only replay.
        e.stopPropagation();
        if (previewState === 'playing') {
          if (vid.paused) vid.play(); else vid.pause();
        }
      });

      $('.lca-mute', div).addEventListener('click', e => {
        e.stopPropagation();
        muted = !muted;
        vid.muted = muted;
        const muteBtn = $('.lca-mute', div);
        muteBtn.innerHTML = muted ? ICO_MUTED : ICO_UNMUTED;
        muteBtn.setAttribute('aria-label', muted ? 'Unmute' : 'Mute');
      });
    }

    // Inline chat input handlers
    const input = $('.lca-preview-input', div);
    const sendBtn = $('.lca-preview-send', div);
    function sendFromPreview() {
      const text = (input.value || '').trim();
      if (!text) return;
      // Hand off to the full chat panel with the user's first message
      openChat(text);
    }
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        sendFromPreview();
      }
    });
    sendBtn.addEventListener('click', e => {
      e.stopPropagation();
      sendFromPreview();
    });
  }

  // ----- MINIMIZED BUBBLE -------------------------------------
  function minimize() {
    mode = 'minimized';
    clearAll();
    const btn = document.createElement('button');
    btn.className = 'lca-root lca-mini';
    btn.setAttribute('aria-label', 'Open chat');
    if (agent.video || agent.photo) {
      btn.innerHTML = mediaTag();
      const v = $('video', btn);
      if (v) v.muted = true;
    } else {
      btn.innerHTML = `<svg class="lca-mini-icon" viewBox="0 0 24 24"><path d="M20 2H4c-1.1 0-2 .9-2 2v18l4-4h14c1.1 0 2-.9 2-2V4c0-1.1-.9-2-2-2zm0 14H6l-2 2V4h16v12z"/></svg>`;
    }
    btn.addEventListener('click', () => {
      if (history.length > 0) openChat();
      else showPreview();
    });
    document.body.appendChild(btn);
  }

  // ----- CHAT PANEL -------------------------------------------
  function openChat(initialMessage) {
    mode = 'chat';
    clearAll();

    const div = document.createElement('div');
    div.className = 'lca-root lca-chat-panel';

    let avatarHtml;
    if (agent.photo) avatarHtml = `<img src="${WORKER_BASE}/media/${esc(agent.photo)}">`;
    else if (agent.video) avatarHtml = `<video src="${WORKER_BASE}/media/${esc(agent.video)}" autoplay muted loop playsinline></video>`;
    else avatarHtml = fallbackInitial();

    const langButtons = (agent.languages || ['English']).map(name =>
      `<button class="lca-lang ${name === 'English' ? 'lca-sel' : ''}" data-lang="${esc(name)}" title="${esc(name)}">${FLAGS[name] || '🌐'}</button>`
    ).join('');

    div.innerHTML = `
      <div class="lca-chat-header">
        <div class="lca-chat-avatar">${avatarHtml}</div>
        <div style="flex:1; min-width:0;">
          <div class="lca-chat-title">${esc(agent.business_name)}</div>
          <div class="lca-chat-status">typically replies in a moment</div>
        </div>
        <button class="lca-chat-close" aria-label="Close">&times;</button>
      </div>
      ${(agent.languages || []).length > 1 ? `<div class="lca-langs">${langButtons}</div>` : ''}
      <div class="lca-msgs" id="lca-msgs"></div>
      <div class="lca-input-row">
        <input class="lca-input" id="lca-input" placeholder="Ask a question..." autocomplete="off">
        <button class="lca-send" id="lca-send">Send</button>
      </div>
    `;
    document.body.appendChild(div);

    $('.lca-chat-close', div).addEventListener('click', minimize);
    div.querySelectorAll('.lca-lang').forEach(b =>
      b.addEventListener('click', () => switchLang(b.dataset.lang, b))
    );
    document.getElementById('lca-send').addEventListener('click', () =>
      sendMessage(document.getElementById('lca-input').value)
    );
    document.getElementById('lca-input').addEventListener('keydown', e => {
      if (e.key === 'Enter') sendMessage(document.getElementById('lca-input').value);
    });

    if (history.length === 0) {
      addMessage('assistant', agent.greeting || `Hi! Welcome to ${agent.business_name}. How can I help?`);
    } else {
      history.forEach(m => addMessage(m.role, m.content, true));
    }

    if (initialMessage) {
      setTimeout(() => sendMessage(initialMessage), 250);
    } else {
      setTimeout(() => {
        const inp = document.getElementById('lca-input');
        if (inp) inp.focus();
      }, 100);
    }
  }

  function switchLang(lang, btn) {
    document.querySelectorAll('.lca-lang').forEach(b => b.classList.remove('lca-sel'));
    btn.classList.add('lca-sel');
    if (lang === 'English') return;
    sendMessage(`Please switch to ${lang} and respond in ${lang} from now on.`, true);
  }

  function addMessage(role, content, skipHistory) {
    const div = document.createElement('div');
    div.className = `lca-msg lca-${role}`;
    // Assistant messages may contain markdown — render it. User messages
    // stay as plain text to be safe (avoids any user-side HTML injection).
    if (role === 'assistant') {
      div.innerHTML = renderMarkdown(content);
    } else {
      div.textContent = content;
    }
    const msgs = document.getElementById('lca-msgs');
    if (msgs) {
      msgs.appendChild(div);
      msgs.scrollTop = msgs.scrollHeight;
    }
    if (!skipHistory) history.push({ role: role, content: content });
    return div;
  }

  async function sendMessage(text, hidden) {
    text = (text || '').trim();
    if (!text) return;
    const inp = document.getElementById('lca-input');
    const sendBtn = document.getElementById('lca-send');
    if (inp) inp.value = '';
    if (sendBtn) sendBtn.disabled = true;

    if (hidden) history.push({ role: 'user', content: text });
    else addMessage('user', text);

    const typing = addMessage('assistant', 'Thinking…', true);
    typing.classList.add('lca-typing');

    try {
      const res = await fetch(`${WORKER_BASE}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agent_id: agentId, messages: history }),
      });
      const data = await res.json();
      if (data.error) throw new Error(data.error);
      typing.remove();
      addMessage('assistant', data.message);
    } catch (err) {
      typing.textContent = 'Sorry — something went wrong reaching the assistant. Please try again.';
      typing.classList.remove('lca-typing');
      console.error('[Luna Chat]', err);
    } finally {
      if (sendBtn) sendBtn.disabled = false;
      if (inp) inp.focus();
    }
  }

  // ----- INIT -------------------------------------------------
  async function init() {
    try {
      const res = await fetch(`${WORKER_BASE}/get-agent/${agentId}`);
      const data = await res.json();
      if (data.error) throw new Error(data.error);
      agent = data;
      theme = T[agent.template] || T.gold;
      injectCss();
      showPreview();
    } catch (err) {
      console.error('[Luna Chat] Init failed:', err);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
}

const WIDGET_JS = '(' + widgetCode.toString() + ')();';
