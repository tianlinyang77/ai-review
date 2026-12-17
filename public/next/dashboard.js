const $ = id => document.getElementById(id);
const icon = (name, extra = '') => `<svg class="icon ${extra}" aria-hidden="true"><use href="#ico-${name}"></use></svg>`;
const escape = s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt = n => n.toLocaleString('zh-CN');
const stateNames = {running:'审查中',queued:'排队中',done:'已完成',paused:'已暂停',skipped:'已跳过',stale:'已过期'};
const pageNames = {overview:'运行概览', queue:'审查任务', rankings:'仓库排行', usage:'模型用量'};
const periods = {last24h:'近 24 小时',last7d:'近 7 天',last30d:'近 30 天',all:'累计'};
const preview = document.body.dataset.preview === 'true';
const scenario = preview ? new URLSearchParams(location.search).get('state') : '';
const storageKey = 'ai-review-dashboard-token';
let token = preview ? 'preview-only' : sessionStorage.getItem(storageKey);
let snapshot, period = 'last24h', page = 'overview', chartType = 'tasks', queueTab = 'active';
let pageNo = 1, loading = false, tipIndex = -1, chartPoints, toastTimer;
const shanghai = new Intl.DateTimeFormat('sv-SE', { timeZone:'Asia/Shanghai', year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit' });
const clock = time => time ? shanghai.format(new Date(time)) : '—';
const shortTime = time => clock(time).slice(5,16).replace('-','/');
const usage = () => period === 'all' ? snapshot.usage : snapshot.usage.windows[period];
const activity = () => snapshot.activity[period];
const interval = b => period === 'all' ? clock(b.startAt).slice(0,7) : shortTime(b.startAt);
const tick = b => period === 'all' ? interval(b) : period === 'last24h' ? interval(b).slice(6) : interval(b).slice(0,5);

function compact(n, html = false) {
  const [div, unit] = n >= 1e8 ? [1e8,'亿'] : n >= 1e4 ? [1e4,'万'] : [1,''];
  const value = (n/div).toLocaleString('zh-CN',{ maximumFractionDigits: div === 1 ? 0 : n/div < 10 ? 2 : 1 });
  return value + (html && unit ? `<small>${unit}</small>` : unit);
}
function duration(sec, html = false) {
  if (sec == null) return '—';
  const [num, unit] = sec >= 86400 ? [Math.floor(sec/86400),'天'] : sec >= 3600 ?
    [+(sec/3600).toFixed(1),'小时'] : sec >= 60 ? [Math.floor(sec/60),'分钟'] : [sec,'秒'];
  return html ? `${num}<small>${unit}</small>` : `${num} ${unit}`;
}
function press(group, key, value) {
  for (const button of $(group).querySelectorAll('button')) {
    button.setAttribute('aria-pressed',button.dataset[key] === value);
  }
}
function notice(message) {
  clearTimeout(toastTimer);
  $('toast').textContent = message;
  $('toast').hidden = false;
  toastTimer = setTimeout(() => $('toast').hidden = true, 2600);
}
function theme(value) {
  document.documentElement.dataset.theme = value;
  $('theme').title = value === 'dark' ? '切换浅色模式' : '切换深色模式';
  $('theme').setAttribute('aria-label',$('theme').title);
  $('theme').innerHTML = icon(value === 'dark' ? 'sun' : 'moon');
}
function meter(value, max, tone = 'violet') {
  return `<progress class="${tone}" value="${value}" max="${max || 1}" aria-label="${value} / ${max}"></progress>`;
}
function detailsList(items) {
  return '<dl>'+items.map(([label,value])=>`<div><dt>${label}</dt><dd>${escape(value)}</dd></div>`).join('')+'</dl>';
}
function showDialog(title, content) {
  $('detailTitle').textContent = title;
  $('detailBody').innerHTML = content;
  $('detail').showModal();
}
function settings() {
  const r = snapshot.runtime;
  showDialog('运行配置', detailsList([
    ['当前模型',r.model || '未配置'],['接口格式',r.apiFormat || '—'],
    ['常规任务占用',`${r.activeWorkers} / ${r.queueWorkers}`],
    ['模型请求占用',`${r.modelPressure?.active ?? '—'} / ${r.modelConcurrency}`],
    ['本地等待模型',`${r.modelPressure?.waiting ?? '—'} 个请求`],
    ['CI 成功回填',r.recoveryActive ? '运行中' : '空闲'],
    ['PR 自动审查',snapshot.service.automaticPrReview ? '已启用' : '未启用'],
    ['CI 失败分析',snapshot.service.ciFailureReview ? '已启用' : '未启用'],
    ['服务运行时长',duration(snapshot.service.uptimeSeconds)],['数据时间',clock(snapshot.generatedAt)]
  ]) + `<p>任务和模型并发分别计数。成功 CI 可单独回填，不占模型槽。本地请求等待数不代表上游模型排队数。</p>
  <div class="actions"><a class="text-link" href="/legacy/" target="_blank" rel="noreferrer">打开旧版看板 ${icon('out')}</a>
  ${preview ? '' : '<button class="primary" id="logout">断开连接</button>'}</div>`);
  if ($('logout')) $('logout').onclick = () => { sessionStorage.removeItem(storageKey); location.reload(); };
}
function about() {
  showDialog('统计口径', `<h3>任务与完成数</h3><p>新增按创建时间统计，PR 多次提交、CI 重跑会分别计数。CI 任务包括成功回填和跳过的工作流，只有部分任务会调用模型。完成按任务最后更新时间统计，只计已完成，排除已跳过、已过期和已暂停。两个数字可能来自不同批任务。</p>
  <h3>报告问题</h3><p>合计已完成 PR 审查报告的问题条数。同一问题可能跨轮次重复，未做缺陷去重，也未统计 CI 日志中的异常。</p>
  <h3>用量与时间</h3><p>按任务最后更新时间汇总已上报用量，推理 Token 已包含在输出中。未上报的请求无法统计。图表按北京时间显示，近 24 小时、7 天和 30 天均从数据时间向前滚动。累计按自然月分组。</p>
  <h3>实时队列</h3><p>等待时长从首次入队算起，包括重试与大 PR 让位的时间。累计暂停记录单独保留。看板仅展示通用服务，不包含独立 LightOp 机器人。</p>`);
}
async function copyBrief() {
  const a = activity(), u = usage();
  const start = clock(a.buckets[0].startAt).slice(0,16);
  const end = clock(snapshot.generatedAt).slice(0,16);
  const scope = period === 'all' ? `截至 ${end}` : `${start} 至 ${end}`;
  const lines = [
    `${preview ? '【演示数据】' : ''}AI Review 简报（${scope}，北京时间）`,
    `${period === 'all' ? '累计接收' : '本期新增'} ${fmt(a.received)} 条任务，覆盖 ${fmt(a.repositories)} 个仓库，其中 PR 审查 ${fmt(a.pr)} 条、CI 任务 ${fmt(a.ci)} 条。`,
    `完成处理 ${fmt(a.done)} 条，其中 PR 审查 ${fmt(a.donePr)} 条、CI 任务 ${fmt(a.doneCi)} 条。已完成的 PR 审查报告 ${fmt(a.findings)} 条问题，跨轮次可能重复。`,
    `已记录模型请求 ${fmt(u.requests)} 次，消耗 ${fmt(u.totalTokens)} Token。`,
    '统计范围为通用服务，不含独立 LightOp 机器人。新增按创建时间，完成和用量按任务更新时间统计。'
  ].join('\n');
  try { await navigator.clipboard.writeText(lines); notice('已复制'+periods[period]+'简报'); }
  catch {
    showDialog('复制简报', '<p>选中文本后复制即可。</p><textarea aria-label="简报正文" readonly></textarea>');
    const field = $('detailBody').querySelector('textarea');
    field.value = lines;
    field.select();
    if (document.queryCommandSupported('copy') && document.execCommand('copy')) { $('detail').close(); notice('已复制简报'); }
  }
}

// Horizontal controls keep every segment within its two observed values.
function linePath(points) {
  let d = `M${points[0].join(' ')}`;
  for (let i=1;i<points.length;i++) {
    const [x,y] = points[i], [px,py] = points[i-1];
    const offset = (x-px)*0.33;
    d += ` C${px+offset} ${py} ${x-offset} ${y} ${x} ${y}`;
  }
  return d;
}
function graphLine(points,base,id,tone,mini = false) {
  const last = points.at(-1);
  if (points.length === 1) return `<circle class="${tone}" cx="${last[0]}" cy="${last[1]}" r="4" fill="var(--tone)"/>`;
  const d = linePath(points);
  return `<g class="${tone}" color="var(--tone)">
    <defs><linearGradient id="${id}" x1="0" x2="0" y1="0" y2="1">
      <stop stop-color="currentColor" stop-opacity="${mini ? .21 : .16}"/><stop offset="1" stop-color="currentColor" stop-opacity=".015"/>
    </linearGradient></defs>
    <path d="${d} L${last[0]} ${base} H${points[0][0]} Z" fill="url(#${id})"/>
    <path d="${d}" fill="none" stroke="currentColor" stroke-width="${mini ? 1.8 : 2.35}" vector-effect="non-scaling-stroke" stroke-linecap="round"/>
    ${mini ? '' : `<circle cx="${last[0]}" cy="${last[1]}" r="4" fill="currentColor" class="point"/>`}</g>`;
}
function spark(key, tone) {
  const values = activity().buckets.map(b => b[key]);
  const max = Math.max(...values,1);
  const pts = values.map((v,i)=>[1+108*i/Math.max(1,values.length-1),35-v/max*30]);
  return `<svg class="spark" viewBox="0 0 110 40" preserveAspectRatio="none" aria-hidden="true">${graphLine(pts,40,'spark-'+key,tone,true)}</svg>`;
}
function renderMetrics() {
  const a = activity(), u = usage();
  const split = (pr,ci) => `PR ${fmt(pr)}<span>·</span>CI ${fmt(ci)}`;
  const items = page === 'usage' ? [
    ['layers','Token 用量','totalTokens',u.totalTokens,`已计量 ${fmt(u.jobs)} 条任务`,'violet'],
    ['inbox','输入 Token','inputTokens',u.inputTokens,`占用量 ${u.totalTokens ? (100*u.inputTokens/u.totalTokens).toFixed(1)+'%' : '—'}`,'blue'],
    ['out','输出 Token','outputTokens',u.outputTokens,`含推理 ${compact(u.reasoningTokens)}`,'green'],
    ['activity','模型请求','requests',u.requests,`每次平均 ${u.requests ? compact(Math.round(u.totalTokens/u.requests)) : '—'} Token`,'orange']
  ] : [
    ['inbox','新增任务','received',a.received,split(a.pr,a.ci),'violet'],
    ['check','已完成','done',a.done,split(a.donePr,a.doneCi),'green'],
    ['flag','报告问题','findings',a.findings,`已完成 ${fmt(a.donePr)} 轮 PR 审查`,'orange'],
    ['layers','Token 用量','totalTokens',u.totalTokens,`${fmt(u.requests)} 次模型请求`,'blue']
  ];
  $('metrics').innerHTML = items.map(([symbol,label,key,value,sub,tone])=>
    `<article class="panel metric ${tone}"><h3><span>${icon(symbol)}</span>${label}</h3><div class="metric-body">
      <strong title="${fmt(value)}">${compact(value,true)}</strong>${spark(key,tone)}</div><p>${sub}</p></article>`).join('');
}

const chartSeries = {
  tasks:[['received','新增任务','violet'],['done','已完成','green']],
  kinds:[['pr','PR 审查','violet'],['ci','CI 任务','blue']],
  findings:[['findings','报告问题','orange']],
  usage:[['inputTokens','输入 Token','violet'],['outputTokens','输出 Token','green']]
};
function hideTip() {
  $('chartTip').hidden = true;
  $('marker')?.replaceChildren();
  tipIndex = -1;
}
function drawChart() {
  const el = $('chart');
  if (!snapshot || !el.clientWidth) return;
  hideTip();
  const list = activity().buckets;
  const series = chartSeries[page==='usage' ? 'usage' : chartType];
  $('legend').innerHTML = series.map(([,name,tone])=>`<span class="${tone}">${name}</span>`).join('');
  const high = Math.max(...list.flatMap(b=>series.map(([key])=>b[key])));
  el.classList.toggle('has-data',high > 0);
  if (!high) {
    chartPoints = null;
    el.innerHTML = `<div class="empty">${icon('bars')}这个时段暂无相关数据</div>`;
    return;
  }
  const power = 10**Math.floor(Math.log10(high/4));
  const step = Math.max(1,[1,1.5,2,2.5,3,4,5,6,8,10].find(x=>x*power >= high/4)*power);
  const max = Math.ceil(step)*4;
  const w=el.clientWidth, h=el.clientHeight, left=String(compact(max)).length*7+13, right=w-18, base=h-25;
  const x=i=>list.length===1 ? (left+right)/2 : left+(right-left)*i/(list.length-1);
  const y=v=>base-(base-9)*v/max;
  const graphics=[];
  for(let i=0;i<=4;i++) {
    const n=max*i/4;
    graphics.push(`<path d="M${left} ${y(n)} H${right}" class="grid-line"/><text x="${left-10}" y="${y(n)+4}" text-anchor="end">${compact(n)}</text>`);
  }
  const labels = Math.min(list.length, Math.max(2,Math.floor((right-left)/(period==='all'?80:65))+1));
  for(let i=0;i<labels;i++) {
    const index = Math.round(i*(list.length-1)/Math.max(labels-1,1));
    graphics.push(`<text x="${x(index)}" y="${h-3}" text-anchor="${i===labels-1 && labels>1?'end':'middle'}">${tick(list[index])}</text>`);
  }
  const lines = series.map(([key,name,tone])=>({key,name,tone,points:list.map((b,i)=>[x(i),y(b[key])])}));
  for(const line of lines) graphics.push(graphLine(line.points,base,'area-'+line.key,line.tone));
  el.innerHTML = `<svg viewBox="0 0 ${w} ${h}" aria-hidden="true">${graphics.join('')}<g id="marker"></g></svg>`;
  chartPoints = {left,right,base,lines};
}
function showTip(index) {
  if(!chartPoints) return;
  const list=activity().buckets;
  tipIndex=Math.max(0,Math.min(list.length-1,index));
  const b=list[tipIndex], {lines,base}=chartPoints, x=lines[0].points[tipIndex][0];
  $('marker').innerHTML = `<path d="M${x} 5 V${base}" class="guide"/>`+
    lines.map(line=>`<circle class="${line.tone} point" fill="var(--tone)" r="5" cx="${x}" cy="${line.points[tipIndex][1]}"/>`).join('');
  const tip=$('chartTip');
  tip.innerHTML = `<strong>${period==='all'?interval(b):shortTime(b.startAt)+' – '+shortTime(b.endAt)}</strong>`+
    lines.map(l=>`<div><span><i class="${l.tone}"></i>${l.name}</span><b>${fmt(b[l.key])}</b></div>`).join('');
  tip.hidden=false;
  const el=$('chart');
  tip.style.left = `${Math.max(8,el.offsetLeft+x+(x+tip.offsetWidth+14>el.clientWidth ? -tip.offsetWidth-14 : 14))}px`;
  tip.style.top = `${el.offsetTop+5}px`;
}
$('chart').onpointermove = e=>{
  if (!chartPoints) return;
  const {left,right}=chartPoints;
  const client = e.clientX-$('chart').getBoundingClientRect().left;
  showTip(Math.round((client-left)/(right-left)*(activity().buckets.length-1)));
};
$('chart').onpointerdown = $('chart').onpointermove;
$('chart').onpointerleave = hideTip;
$('chart').onblur = hideTip;
$('chart').onkeydown = e=>{
  if(e.key==='Escape') hideTip();
  if(!['ArrowLeft','ArrowRight'].includes(e.key)) return;
  e.preventDefault();
  showTip(tipIndex<0 ? activity().buckets.length-1 : tipIndex+(e.key==='ArrowLeft'?-1:1));
};
new ResizeObserver(drawChart).observe($('chart'));

function renderLoad() {
  const {runtime:r,totals,activeJobs} = snapshot;
  const p=r.modelPressure;
  const queued=activeJobs.filter(job=>job.status==='queued');
  $('running').textContent=fmt(totals.running);
  $('pending').textContent=fmt(totals.pending);
  $('oldest').innerHTML=duration(queued.length ? queued[0].elapsedSeconds : null,true);
  $('model').textContent=r.model || '未配置';
  $('modelWait').textContent = p ? `等待模型 ${p.waiting}` : '暂无占用数据';
  $('capacity').innerHTML = [
    ['常规任务',r.activeWorkers,r.queueWorkers,'violet'],
    ['模型并发',p?.active,r.modelConcurrency,'green']
  ].map(([title,value,max,tone])=>`<div class="${tone}">
    <div class="capacity-label"><span>${title}</span><b>${value ?? '—'} <span class="muted">/ ${max}</span></b></div>
    <div class="lanes" aria-hidden="true">${Array.from({length:max},(_,i)=>`<span class="${i<value?'occupied':''}"></span>`).join('')}</div></div>`).join('');
}
function renderUsage() {
  const u=usage();
  const pr=snapshot.usage.kinds.find(k=>k.kind==='pr'),ci=snapshot.usage.kinds.find(k=>k.kind==='ci');
  $('composition').innerHTML=`<h2>累计用量构成</h2>
  <div class="ratio"><svg aria-hidden="true"><rect class="violet" width="${snapshot.usage.totalTokens ? 100*pr.totalTokens/snapshot.usage.totalTokens:0}%" height="10"/><rect class="green" x="${snapshot.usage.totalTokens ? 100*pr.totalTokens/snapshot.usage.totalTokens:0}%" width="${snapshot.usage.totalTokens ? 100*ci.totalTokens/snapshot.usage.totalTokens:0}%" height="10"/></svg></div>
  <div class="legend"><span class="violet">PR 审查</span><span class="green">CI 任务</span></div>
  ${detailsList([['PR 审查',fmt(pr.totalTokens)],['CI 任务',fmt(ci.totalTokens)],['累计 Token',fmt(snapshot.usage.totalTokens)]])}
  <p class="muted">${snapshot.usage.firstAt?'从 '+clock(snapshot.usage.firstAt).slice(0,10)+' 开始计量。':'暂无已上报用量。'}推理 Token 已计入输出。</p>`;
  const rows = activity().buckets.slice().reverse();
  $('daily').innerHTML=`<div class="panel-head"><h2>用量明细</h2><span class="muted">${periods[period]} · ${fmt(u.requests)} 次已记录请求</span></div>
    <div class="daily-scroll" tabindex="0"><table><thead><tr><th>时段起点（北京）</th><th>模型请求</th><th>输入 Token</th><th>输出 Token</th><th>合计 Token</th></tr></thead>
    <tbody>${rows.map(b=>`<tr><td>${interval(b)}</td><td>${fmt(b.requests)}</td><td>${fmt(b.inputTokens)}</td><td>${fmt(b.outputTokens)}</td><td><strong>${fmt(b.totalTokens)}</strong></td></tr>`).join('')}</tbody></table></div>`;
}
function renderRanks() {
  const list = snapshot.rankings.activeRepositories;
  const allTime = $('rankPeriod')?.value==='all';
  const tokens=allTime?snapshot.usage.repositories:snapshot.rankings.tokenUsage.repositories;
  function rows(items,key,tone) {
    if (!items.length) return '<p class="empty">暂无仓库记录</p>';
    return `<ol>${items.map(row=>`<li>
      <a class="repo-name" href="${escape(row.href)}" target="_blank" rel="noreferrer">${escape(row.repository)}${icon('out')}</a>
      <strong title="${fmt(row[key])}">${compact(row[key])}${key==='tasks'?' 条':''}</strong>
      ${meter(row[key],items[0][key],tone)}
      <small>${key==='tasks'? `PR ${fmt(row.pr)} · CI ${fmt(row.ci)}` : `${fmt(row.requests)} 次请求 · 输入 ${compact(row.inputTokens)} · 输出 ${compact(row.outputTokens)}`}</small>
    </li>`).join('')}</ol>`;
  }
  $('ranks').innerHTML=`<article class="panel ranking"><div class="panel-head"><h2>活跃仓库</h2><span class="muted">近 7 天 · 前 8 名</span></div>
  <p class="muted">统计期间更新的运行、排队、暂停与完成任务</p>${rows(list,'tasks','violet')}</article>
  <article class="panel ranking"><div class="panel-head"><h2>Token 消耗</h2>
  <select id="rankPeriod" aria-label="Token 排行范围"><option value="last7d">近 7 天</option><option value="all" ${allTime?'selected':''}>累计</option></select></div>
  <p class="muted">按已记录用量排序 · 前 ${allTime?'10':'8'} 名</p>${rows(tokens,'totalTokens','green')}</article>`;
  $('rankPeriod').onchange=renderRanks;
}

let visibleJobs=[];
function scopeJobs() {
  return queueTab==='active'?snapshot.activeJobs:queueTab==='recent'?snapshot.jobs:snapshot.attentionJobs;
}
function taskProgress(job) {
  const p=job.progress;
  if (job.status==='running' && p.total) return `<div class="progress">${meter(p.completed,p.total)}${fmt(p.completed)} / ${fmt(p.total)} 批</div>`;
  if(job.status==='paused') return escape(job.reason || '等待复查');
  if(job.status==='done') return job.kind==='pr' ? `报告 ${fmt(p.findings)} 条问题` : '处理完成';
  if(job.retryAt && Date.parse(job.retryAt)>Date.parse(snapshot.generatedAt)) return `${clock(job.retryAt).slice(11,16)} 后重试`;
  if(job.reason) return escape(job.reason);
  if(job.status==='queued')return '等待执行';
  if(job.status==='running')return job.kind==='ci'?'处理工作流':'准备审查';
  return '—';
}
function openJob(job) {
  const p=job.progress;
  const items=[['仓库',job.repository],['类型',job.kind==='pr'?'PR 审查':'CI 任务'],['状态',stateNames[job.status]],['入队',clock(job.createdAt)],['最近变化',clock(job.updatedAt)]];
  if (job.status==='queued' && job.retryAt) items.push(['最早重试',clock(job.retryAt)]);
  if (p.total) items.push(['已完成批次',`${p.completed} / ${p.total}`],['失败批次',p.failures]);
  if(job.kind==='pr' && (p.findings || job.status==='done')) items.push(['报告问题',p.findings+' 条']);
  showDialog(taskLabel(job),detailsList(items)+
    (job.reason?`<h3>${escape(job.reason)}</h3>`:'')+(job.nextStep?`<p>${escape(job.nextStep)}</p>`:'')+
    `<div class="actions"><a class="primary" href="${escape(job.href)}" target="_blank" rel="noreferrer">在 GitHub 查看${preview?'仓库':''}${icon('out')}</a></div>`);
}
function setTab(tab,status='all',reset=false) {
  queueTab=tab;
  pageNo=1;
  press('tabs','tab',tab);
  const kinds=tab==='active'?['running','queued']:Object.keys(stateNames);
  $('status').hidden=tab==='paused';
  $('status').innerHTML='<option value="all">全部状态</option>'+kinds.map(key=>`<option value="${key}">${stateNames[key]}</option>`).join('');
  $('status').value=status;
  if (reset) { $('kind').value='all'; $('search').value=''; }
  if(snapshot)renderQueue();
}
const taskLabel = job => job.reference.replace(/^Run /,'CI #');
function renderQueue() {
  const query=$('search').value.trim().toLowerCase(), kind=$('kind').value,status=$('status').value;
  const src=scopeJobs();
  const items=src.filter(job=>(kind==='all'||job.kind===kind)&&(status==='all'||job.status===status)&&
    `${job.repository} ${job.reference} ${taskLabel(job)}`.toLowerCase().includes(query));
  const size=page==='queue'?15:6, pages=Math.max(1,Math.ceil(items.length/size));
  pageNo=Math.min(pageNo,pages);
  visibleJobs=items.slice((pageNo-1)*size,pageNo*size);
  $('taskPanel').querySelector('h2').textContent=page==='queue'?'任务列表':'任务动态';
  $('allTasks').hidden=page==='queue';
  $('activeCount').textContent=fmt(snapshot.activeJobs.length);
  $('recentCount').textContent=snapshot.jobs.length;
  $('pausedCount').textContent=fmt(snapshot.attentionJobs.length);
  const a=snapshot.attentionSummary;
  $('queueNote').hidden=queueTab==='active';
  $('queueNote').textContent=queueTab==='paused'?
    `累计暂停记录 · PR 未完成 ${fmt(a.prFailed+a.prPending+a.verificationExhausted)} · CI 未完成 ${fmt(a.ciUnfinished)} · 执行异常 ${fmt(a.workerError)} · 其他 ${fmt(a.other)}`:
    '按最近更新时间展示最新 50 条任务，包含已跳过和已过期的记录。';
  $('match').textContent=`共 ${fmt(items.length)} 条`;
  $('clear').hidden=!(kind!=='all'||status!=='all'||query);
  $('pageInfo').textContent=`${pageNo} / ${pages}`;
  $('prev').disabled=pageNo<=1;
  $('next').disabled=pageNo>=pages;
  if (!visibleJobs.length) {
    const message=src.length?'没有匹配的任务':queueTab==='active'?'当前队列为空':queueTab==='paused'?'暂无暂停记录':'暂无任务记录';
    $('taskContent').innerHTML=`<div class="empty">${icon('inbox')}${message}${queueTab==='active'&&!src.length?'<button class="text-link" id="seeRecent">查看最近记录</button>':''}</div>`;
    if ($('seeRecent')) $('seeRecent').onclick=()=>setTab('recent','all',true);
    return;
  }
  $('taskContent').innerHTML=`<table class="job-table">
    <thead><tr><th>仓库</th><th>任务</th><th>状态</th><th>${queueTab==='paused'?'暂停原因':'进度 / 结果'}</th><th>${queueTab==='active'?'入队时长':'最近变化'}</th><th>详情</th></tr></thead>
    <tbody>${visibleJobs.map((job,i)=>{
      const pr=job.kind==='pr';
      const full=escape(job.repository);
      return `<tr>
        <td><span class="repo-name" title="${full}">${icon('repo')}${escape(job.repository.replace(/^HYGON-AI\//i,''))}</span></td>
        <td><a class="job-link ${pr?'violet':'blue'}" href="${escape(job.href)}" target="_blank" rel="noreferrer">${icon(job.kind)}${escape(taskLabel(job))}${icon('out','external')}</a></td>
        <td><span class="pill ${job.status}">${stateNames[job.status]}</span></td>
        <td>${taskProgress(job)}</td>
        <td title="${clock(queueTab==='active'?job.createdAt:job.updatedAt)}">${queueTab==='active'?duration(job.elapsedSeconds):duration(job.ageSeconds)+'前'}</td>
        <td><button class="icon-button" data-row="${i}" aria-label="${full} ${escape(job.reference)} 详情">${icon('chevron')}</button></td>
      </tr>`;
    }).join('')}</tbody></table>`;
}
$('taskContent').onclick=e=>{
  const row=e.target.closest('[data-row]');
  if(row) openJob(visibleJobs[row.dataset.row]);
};
$('tabs').onclick=e=>{
  const b=e.target.closest('[data-tab]');
  if(b)setTab(b.dataset.tab);
};
for (const id of ['search','kind','status']) {
  $(id).addEventListener(id==='search'?'input':'change',()=>{ pageNo=1; renderQueue(); });
}
$('prev').onclick=()=>{pageNo--;renderQueue();};
$('next').onclick=()=>{pageNo++;renderQueue();};
$('clear').onclick=()=>setTab(queueTab,'all',true);
document.querySelectorAll('[data-scope]').forEach(button=>{
  button.onclick=()=>{
    setTab('active',button.dataset.scope,true);
    $('taskPanel').scrollIntoView({block:'start'});
  };
});

function render() {
  const top = page==='overview', isUsage=page==='usage', chart=top||isUsage;
  $('pageTitle').textContent=pageNames[page];
  document.title=`AI Review · ${pageNames[page]}`;
  for(const link of document.querySelectorAll('nav a')) {
    if(link.hash==='#'+page)link.setAttribute('aria-current','page');
    else link.removeAttribute('aria-current');
  }
  $('period').hidden=!chart;
  $('brief').hidden=!chart;
  $('metrics').hidden=!chart;
  $('analytics').hidden=!chart;
  $('load').hidden=!top;
  $('trendSwitch').hidden=!top;
  $('composition').hidden=!isUsage;
  $('taskPanel').hidden=!top&&page!=='queue';
  $('ranks').hidden=page!=='rankings';
  $('daily').hidden=!isUsage;
  $('trendTitle').textContent=isUsage?'Token 使用趋势':'任务趋势';
  if (!snapshot) return;
  $('coverage').hidden=!top;
  if (top) $('coverage').textContent='覆盖 '+fmt(activity().repositories)+' 个仓库';
  if (chart) {
    renderMetrics();
    drawChart();
    if(top) renderLoad();
    else renderUsage();
  }
  if (top || page==='queue') renderQueue();
  if (page==='rankings') renderRanks();
}
function navigate() {
  const route=location.hash.slice(1);
  if (route==='main') { $('main').focus(); return; }
  page=Object.hasOwn(pageNames,route)?route:'overview';
  if(route==='runtime' && snapshot)settings();
  pageNo=1;
  render();
  window.scrollTo(0,0);
}
$('period').onclick=e=>{
  const b=e.target.closest('[data-range]');
  if(!b)return;
  period=b.dataset.range;
  press('period','range',period);
  render();
};
$('trendSwitch').onclick=e=>{
  const b=e.target.closest('[data-chart]');
  if (!b)return;
  chartType=b.dataset.chart;
  press('trendSwitch','chart',chartType);
  drawChart();
};
function service(label,state) {
  $('service').textContent=label;
  $('service').className='pill '+state;
}
function openLogin(error='') {
  if ($('detail').open) $('detail').close();
  $('loginError').hidden=!error;
  $('loginError').textContent=error;
  if (!$('connect').open) $('connect').showModal();
  $('token').focus();
}
async function refresh() {
  if(loading)return;
  if(!token) {openLogin();return;}
  loading=true;
  $('loading').hidden=Boolean(snapshot);
  $('refresh').disabled=true;
  $('login').querySelector('button').disabled=true;
  $('login').querySelector('button').textContent='正在连接…';
  try {
    const response=await fetch('/api/dashboard'+(scenario?'?state='+encodeURIComponent(scenario):''),{
      headers:{authorization:`Bearer ${token}`},cache:'no-store',signal:AbortSignal.timeout(45000)
    });
    if (response.status===401) {
      sessionStorage.removeItem(storageKey);
      token='';
      $('token').value='';
      service('需要授权','attention');
      openLogin('令牌无效或已失效，请重新输入。');
      return;
    }
    if(!response.ok)throw new Error(response.status===503?'服务未启用看板访问。':'暂时无法读取数据。');
    const data=await response.json();
    if (!data.activity)throw new Error('看板数据版本不匹配，请刷新页面。');
    snapshot=data;
    if(!preview)sessionStorage.setItem(storageKey,token);
    if ($('connect').open) $('connect').close();
    $('token').value='';
    $('stamp').textContent=`${clock(data.generatedAt).slice(11)} 更新`;
    $('alert').hidden=true;
    service(data.service.status==='healthy'?'已连接':data.service.statusLabel,data.service.status);
    const pressure=data.runtime.modelPressure;
    $('cooldown').hidden=!pressure?.retryAt;
    if (pressure?.retryAt) {
      $('cooldown').textContent=pressure.probing || pressure.retryAt<=Date.parse(data.generatedAt)
        ?'模型通道正在恢复，等待实际请求验证可用性。'
        :`模型暂时不可用，预计 ${shortTime(pressure.retryAt)} 后尝试恢复。任务已保留在队列。`;
    }
    $('main').classList.remove('waiting');
    render();
  } catch (error) {
    service('连接异常','error');
    const msg=error.name==='TimeoutError'?'读取看板超时。':error instanceof TypeError?'连接失败，请检查网络。':error.message;
    if ($('connect').open) openLogin(msg);
    $('alert').hidden=false;
    $('alert').textContent=msg+(snapshot?' 已保留上次结果，请留意更新时间。':' 请稍后重试。');
    if (!snapshot) $('main').classList.add('waiting');
  } finally {
    loading=false;
    $('loading').hidden=true;
    $('refresh').disabled=false;
    $('login').querySelector('button').disabled=false;
    $('login').querySelector('button').textContent='连接看板';
  }
}
for(const node of document.querySelectorAll('[data-icon]')) node.outerHTML=icon(node.dataset.icon);
theme(localStorage.getItem('ai-review-theme')==='dark'?'dark':'light');
$('theme').onclick=()=>{
  const next=document.documentElement.dataset.theme==='light'?'dark':'light';
  theme(next);
  localStorage.setItem('ai-review-theme',next);
};
$('preview').hidden=!preview;
$('connect').oncancel=e=>e.preventDefault();
$('login').onsubmit=e=>{
  e.preventDefault();
  token=$('token').value.trim();
  if (token)refresh();
};
$('settings').onclick=$('loadInfo').onclick=()=>{ if(snapshot)settings();else refresh(); };
$('close').onclick=()=>$('detail').close();
$('brief').onclick=()=>{if(snapshot)copyBrief();};
$('info').onclick=about;
$('refresh').onclick=refresh;
window.addEventListener('hashchange',navigate);
setTab('active');
$('main').classList.add('waiting');
navigate();
refresh();
setInterval(()=>{if(token && !document.hidden && !$('connect').open) refresh();},15000);
document.addEventListener('visibilitychange',()=>{if(token && !document.hidden && !$('connect').open)refresh();});
