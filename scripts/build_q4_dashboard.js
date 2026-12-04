// Build the public dashboard from a private period export. Publish aggregates only.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const ROOT = path.resolve(__dirname, '..');
const DIR = path.join(ROOT, 'reports/q4-touches-dashboard');
const PEOPLE = ['Маша', 'Лиза', 'Саша'];
const FIELDS = ['new', 'live', 'wait_task', 'demo_kp', 'handed'];
const DAY = 86400000;
// Период отчёта задаётся в config.json: from — первый день, until — последний возможный день.
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const date = (s) => Date.parse(s + 'T00:00:00+03:00');
const iso = (t) => new Date(t + 3 * 3600000).toISOString().slice(0, 10);
const fmt = (t) => new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', timeZone: 'Europe/Minsk' }).format(t);

function aggregate(raw) {
  const from = date(raw.period.current.from);
  const to = date(raw.period.current.to) + DAY - 1;
  const excluded = new Set(raw.leads.filter(l => l.status_id === 143 && l.loss_reason_id === 24880686).map(l => l.id));
  const leads = raw.leads.filter(l => !excluded.has(l.id));
  const byId = new Map(leads.map(l => [l.id, l]));
  const events = raw.events.filter(e => byId.has(e.lead_id));
  const notes = raw.notes.filter(n => byId.has(n.lead_id));
  // Какие этапы amoCRM считаются в колонках — ID этапов из config.json (устойчиво к переименованиям).
  const stages = {};
  for (const key of ['wait_task', 'demo_kp', 'handed']) {
    const ids = (CONFIG.stages && CONFIG.stages[key]) || [];
    if (!ids.length) throw new Error('В config.json не заданы этапы для ' + key);
    stages[key] = new Set(ids);
  }
  const grouped = new Map();
  for (const e of events.filter(e => e.type === 'lead_status_changed')) {
    if (!grouped.has(e.lead_id)) grouped.set(e.lead_id, []);
    grouped.get(e.lead_id).push(e);
  }
  const arrivals = [];
  for (const list of grouped.values()) {
    list.sort((a,b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    list.forEach((e,i) => {
      const prev = list[i-1], next = list[i+1];
      // Откат = пара A→B, B→A в пределах 10 минут (ошибочный клик); обе записи не считаются.
      const reverted = next && next.from_status_id === e.to_status_id && next.to_status_id === e.from_status_id && Date.parse(next.created_at) - Date.parse(e.created_at) <= 600000;
      const returned = prev && prev.from_status_id === e.to_status_id && prev.to_status_id === e.from_status_id && Date.parse(e.created_at) - Date.parse(prev.created_at) <= 600000;
      if (!reverted && !returned) arrivals.push(e);
    });
  }
  // Живые диалоги: этапы из config.json (stages.live) — ответили, разговор идёт, команде ещё не передан.
  const liveStages = new Set((CONFIG.stages && CONFIG.stages.live) || []);
  if (!liveStages.size) throw new Error('В config.json не заданы этапы для live');
  // Этап карточки на момент t: from первого перехода после t, иначе текущий этап.
  const stageAt = (l, t) => {
    const after = (grouped.get(l.id) || []).find(e => Date.parse(e.created_at) > t);
    return after ? after.from_status_id : l.status_id;
  };
  // Был ли контакт в живом диалоге хотя бы раз за [a, b]: стоял в таком этапе на начало или пришёл в него внутри.
  const liveDuring = (l, a, b) => Date.parse(l.created_at) <= b && (liveStages.has(stageAt(l, a)) ||
    arrivals.some(e => e.lead_id === l.id && liveStages.has(e.to_status_id) && Date.parse(e.created_at) >= a && Date.parse(e.created_at) <= b));
  // liveMode: 'end' — снимок на конец периода (недели, месяцы); 'during' — хотя бы раз за период (итог вверху).
  function period(a,b,liveMode='end') {
    const inside = x => Date.parse(x.created_at) >= a && Date.parse(x.created_at) <= b;
    return PEOPLE.map(newbiz => {
      const owned = leads.filter(l => l.newbiz === newbiz);
      const live = liveMode === 'during'
        ? owned.filter(l => liveDuring(l, a, b)).length
        : owned.filter(l => Date.parse(l.created_at) <= b && liveStages.has(stageAt(l, b))).length;
      const row = {newbiz, new: owned.filter(inside).length, live};
      for (const [key,id] of Object.entries(stages)) row[key] = new Set(arrivals.filter(e => inside(e) && id.has(e.to_status_id) && byId.get(e.lead_id).newbiz === newbiz).map(e => e.lead_id)).size;
      return row;
    });
  }
  const months = [];
  for (let a = from; a <= to;) {
    const d = new Date(a + 3 * 3600000);
    const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth()+1, 1) - 3 * 3600000;
    const month = new Intl.DateTimeFormat('ru-RU', {month: 'long',timeZone: 'Europe/Minsk'}).format(a);
    months.push(...period(a, Math.min(to, next-1)).map(r => ({month: month[0].toUpperCase()+month.slice(1), ...r})));
    a = next;
  }
  const weeks = [];
  const weekday = (new Date(from + 3 * 3600000).getUTCDay()+6)%7;
  for (let mon = from - weekday*DAY; mon <= to; mon += 7*DAY) {
    const a = Math.max(from,mon), b = Math.min(to,mon+7*DAY-1);
    const month = new Intl.DateTimeFormat('ru-RU',{month:'long',timeZone:'Europe/Minsk'}).format(a);
    weeks.push(...period(a,b).map(r => ({week_start:iso(a), week: `${fmt(a)} — ${fmt(b)}`, month:month[0].toUpperCase()+month.slice(1),...r})));
  }
  return {quarter:period(from,to,'during'),months,weeks,meta:{from:raw.period.current.from,to:raw.period.current.to}};
}

function main() {
  const input = process.argv[2];
  let raw;
  if (input) raw = JSON.parse(fs.readFileSync(input,'utf8'));
  else {
    const today = new Intl.DateTimeFormat('en-CA', {timeZone:'Europe/Minsk',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
    const to = today > CONFIG.until ? CONFIG.until : today;
    const fetch = spawnSync(process.execPath,[path.join(__dirname,'fetch_period_report_data.js'),CONFIG.from,to],{encoding:'utf8',maxBuffer:30*1024*1024});
    process.stderr.write(fetch.stderr || '');
    if(fetch.status !== 0) throw new Error('Не удалось получить выгрузку');
    raw = JSON.parse(fetch.stdout);
  }
  const data = aggregate(raw);
  let html = fs.readFileSync(path.join(DIR,'template.html'),'utf8');
  html = html.replace('1 октября — 19 ноября 2026.', `${fmt(date(data.meta.from))} — ${fmt(date(data.meta.to))} ${data.meta.to.slice(0,4)}.`)
    .replace('на 19 ноября 2026', `на ${fmt(date(data.meta.to))} ${data.meta.to.slice(0,4)}`)
    .replace('16–19 ноября', `${fmt(date(data.weeks.at(-1).week_start))} — ${fmt(date(data.meta.to))}`)
    .replace('Неделя 26 октября — 1 ноября отнесена к октябрю.', 'Неделя на стыке месяцев относится к месяцу, в котором она начинается.')
    .replace("'Итого за квартал'", "'Итого за период'")
;
  // Метка версии, чтобы браузеры не показывали устаревший data.js из кеша.
  html = html.replace('<script src="data.js"></script>', `<script src="data.js?v=${Date.now()}"></script>`);
  fs.writeFileSync(path.join(DIR,'index.html'),html);
  fs.writeFileSync(path.join(DIR,'data.js'),'window.Q4_DATA = '+JSON.stringify(data)+';\n');
  const site = path.join(ROOT,'site');
  fs.mkdirSync(path.join(site,'vendor'),{recursive:true});
  for (const file of ['index.html','data.js','vendor/d3.min.js']) fs.copyFileSync(path.join(DIR,file),path.join(site,file));
  fs.writeFileSync(path.join(site,'.nojekyll'),'');
  fs.writeFileSync(path.join(site,'robots.txt'),'User-agent: *\nDisallow: /\n');
  console.log(JSON.stringify({totals:Object.fromEntries(FIELDS.map(k=>[k,data.quarter.reduce((a,r)=>a+r[k],0)])),weeks:data.weeks.length/3,months:data.months.length/3}));
}
if (require.main === module) main();
module.exports = {aggregate, main};
