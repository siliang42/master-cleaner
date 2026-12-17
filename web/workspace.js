'use strict';

// Decisions are computed from the current report; no search or path history is persisted.
let lens = 'all';
let visibleItems = [];
const copy = (zh, en) => window.I18N?.locale === 'en' ? en : zh;
const recommend = i => !i.duplicate && i.risk === 'safe' && i.defaultSelected && i.strategy === 'quarantine';
const canArchive = i => !i.duplicate && i.strategy !== 'info' && i.module === 'large-files' && !!i.meta?.archiveKey;
const choices = {
  all: () => true,
  safe: recommend,
  review: i => !recommend(i) && i.strategy !== 'info' && !i.duplicate,
  archive: canArchive,
  selected: i => state.selected.has(i.id),
};

function applyLens(modules) {
  const query = $('#find-item').value.trim().toLocaleLowerCase();
  return modules.filter(m => !state.filter || m.category === state.filter).map(m => ({
    ...m, items: m.items.filter(i => choices[lens](i) && (!query ||
      [i.label, i.path, i.category, m.title].some(s => s && L(s).toLocaleLowerCase().includes(query)))),
  })).filter(m => m.items.length);
}

function resetTools() {
  lens = 'all';
  visibleItems = [];
  $('#find-item').value = '';
  $('#tools').hidden = !state.report;
  state.mode = 'quarantine';
  $$('.seg[data-mode]').forEach(el => el.classList.toggle('active', el.dataset.mode === state.mode));
}

function updateMatchCount() {
  const hidden = state.selected.size - visibleItems.filter(choices.selected).length;
  const n = visibleItems.length;
  $('#match-count').textContent = copy(`显示 ${n} 项`, `${n} shown`) + (hidden > 0 ? copy(` · 另有 ${hidden} 项已选但不可见`, ` · ${hidden} selected outside this view`) : '');
  $('#pick-none').disabled = !state.selected.size;
  $('#pick-safe').disabled = !visibleItems.some(recommend);
}

function updateTools(shown, live) {
  visibleItems = shown.flatMap(m => m.items);
  $('#tools').hidden = false;
  $$('#lenses button').forEach(b => b.setAttribute('aria-pressed', String(lens === b.dataset.lens)));
  const recommended = live.filter(recommend);
  $('#work-title').textContent = copy('逐项复核', 'Review your scan');
  $('#work-sub').textContent = copy(`建议隔离 ${recommended.length} 项。估算占用不等于立即释放的空间。`,
    `${recommended.length} recommended for the vault. Estimated size is not space freed.`);
  const key = $('#stats .stat.accent .k');
  if (key) key.textContent = copy('候选占用', 'Candidate size');
}

function showMode() {
  $('#mode-hint').textContent = {
    quarantine: copy('可撤销 · 清空保险库才释放空间', 'Restorable until the vault is emptied'),
    trash: copy('清空系统回收站后释放空间', 'Empty system trash to free space'),
    delete: copy('永久删除 · 无法撤销', 'Permanent · cannot be undone'),
  }[state.mode];
  $('#mode-hint').classList.toggle('permanent', state.mode === 'delete');
}

function advice(i) {
  if (i.duplicate) return copy('其他项目已包含此项，不要重复处理。', 'Already counted elsewhere. Avoid selecting both.');
  if (i.strategy === 'info') return copy('仅供查看，不会修改。', 'Report only. Nothing will be changed.');
  if (i.meta?.buildRoot) return copy(`${i.count} 个已忽略的编译中间文件，至少 24 小时未改动。清理后需重新构建。`, `${i.count} Git-ignored compiler outputs unchanged for at least 24 hours. Rebuild after cleanup.`);
  if (i.label === 'NuGet packages') return copy('可能依赖私有源。请确认能还原所有版本后再选择。', 'May rely on private feeds. Check all versions can be restored.');
  if (i.meta?.marker) return copy('整目录处理。请先确认无自定义文件且依赖能重新安装。', 'Whole folder. Check for local changes and confirm dependencies can be reinstalled.');
  if (i.strategy === 'exec') return copy('命令无法隔离。请单独复核影响。', 'A command cannot be put in the vault. Review it separately.');
  if (canArchive(i)) return copy('先试压缩，保留文件内容。勾选则按批量方式清理。', 'Archive to preserve content. Checking this box selects it for cleanup instead.');
  if (i.risk === 'expert') return copy('可能影响应用数据或本地历史，建议保留。', 'Keep unless you understand the impact on app data and history.');
  if (!recommend(i)) return copy('请先检查用途和备份，不自动选择。', 'Check its purpose and your backup before selecting.');
  if (/dev|project/.test(i.module)) return copy('建议隔离 · 下次构建可能需要重新编译或下载。', 'Vault recommended. The next build may recompile or download dependencies.');
  if (/log|日志/i.test(i.category + i.label)) return copy('建议隔离 · 排查问题时可能需要旧日志。', 'Vault recommended. Keep old logs if diagnosing a problem.');
  return copy('建议隔离 · 低风险，可从保险库还原。', 'Vault recommended. Low risk, recoverable from the vault.');
}

function attachAdvice(row, item) {
  const line = document.createElement('div');
  line.className = 'advice';
  line.textContent = advice(item);
  $('.label', row).after(line);
  if (!canArchive(item)) return;
  const button = document.createElement('button');
  button.className = 'archive-link';
  button.textContent = copy('校验压缩', 'Archive');
  button.onclick = () => openArchive(item);
  $('.size', row).append(button);
}

function openArchive(item) {
  const dialog = $('#archive-panel'), confirm = $('#confirm-archive'), dismiss = $('#dismiss-archive');
  const replace = $('#replace-file'), status = $('#archive-status');
  const scan = state.report.finishedAt;
  const label = item.path.split(/[\\/]/).pop();
  const target = label + '.gz';
  $('#archive-title').textContent = copy('本地校验压缩', 'Verified local archive');
  $('#archive-name').textContent = target;
  $('#archive-info').textContent = copy(
    `文件大小 ${fmt(item.meta.logicalSize)}，磁盘占用 ${fmt(item.meta.allocated)}。在原目录创建 gzip 文件，完整解压、逐字节比对并校验 SHA-256。只保存内容，不保留原文件权限或扩展属性。`,
    `File size ${fmt(item.meta.logicalSize)}, on disk ${fmt(item.meta.allocated)}. Creates a gzip alongside the file, reads it back and verifies every byte and SHA-256. Contents only, not permissions or extended attributes.`);
  $('#replace-option').hidden = !item.meta.replaceable;
  $('#replace-option span').textContent = copy('校验通过后移除原件（使用前需解压）', 'Remove original after verification. Decompress before use.');
  replace.checked = false;
  replace.disabled = false;
  confirm.hidden = false;
  dismiss.textContent = copy('取消', 'Cancel');
  const describe = () => {
    confirm.textContent = replace.checked ? copy('校验后替换', 'Verify and replace') : copy('保留原件并压缩', 'Archive and keep original');
    confirm.classList.toggle('warn', replace.checked);
    status.textContent = replace.checked ? copy('原件不会进入保险库。若文件在用或没有节省空间，将停止替换。', 'The original will not enter the vault. Replacement stops if busy or no space would be saved.') : copy('保留两份文件会额外占用空间。归档不执行批量清理。', 'Keeping both files uses extra space. No batch cleanup will run.');
  };
  replace.onchange = describe;
  describe();
  dialog.oncancel = e => { if (confirm.disabled) e.preventDefault(); };
  dismiss.onclick = () => dialog.close();
  confirm.onclick = async () => {
    replace.disabled = confirm.disabled = dismiss.disabled = true;
    status.textContent = copy('正在压缩并回读校验，请保持窗口打开…', 'Compressing and verifying. Keep this window open…');
    const mode = replace.checked ? 'replace' : 'copy';
    try {
      const response = await fetch('/api/archive', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: item.id, scan, mode, confirm: replace.checked ? 'replace-verified' : undefined }) });
      const result = await response.json();
      if (!response.ok) {
        const reasons = {
          busy: copy('文件在用、受保护或无法确认占用。', 'Busy, protected or unable to verify idle state.'),
          space: copy('临时空间不足。', 'Not enough temporary space.'),
          changed: copy('扫描已过期，或目标文件已存在。', 'Scan expired or output already exists.'),
          'no-gain': copy('压缩后未减少磁盘占用。', 'Compression would not reduce allocated size.'),
          verify: copy('内容校验未通过。', 'Content verification failed.'),
        };
        status.textContent = (reasons[result.error] || copy('未完成归档。', 'Archive incomplete.')) + copy(' 未替换原件，请检查目录并重新扫描。', ' Original not replaced. Check the folder and rescan.');
        return;
      }
      const delta = fmt(result.allocated - result.compressed);
      const outcome = result.replaced ? copy(`已替换，文件占用减少 ${delta}。`, `Replaced. Allocated size reduced by ${delta}.`) : copy('已保留原件。', 'Original retained.');
      status.textContent = `${outcome} ${copy('压缩包', 'Archive')}: ${fmt(result.compressed)}\nSHA-256: ${result.sha256}`;
      $('#replace-option').hidden = true;
      state.filter = null;
      state.scanModules = 'large-files';
      runScan();
    } catch {
      status.textContent = copy('连接中断。请先检查原目录，再决定是否重试。', 'Connection interrupted. Check the original folder before retrying.');
    } finally {
      confirm.hidden = true;
      confirm.disabled = dismiss.disabled = false;
      dismiss.textContent = copy('关闭', 'Close');
      dismiss.focus();
    }
  };
  dialog.showModal();
  dismiss.focus();
}

function initWorkspace() {
  $('#work-title').textContent = copy('磁盘工作台', 'Disk workspace');
  $('#work-sub').textContent = copy('扫描不会改动文件。先看影响，再决定如何处理。', 'Scanning changes nothing. Review the impact before taking action.');
  $('#scan-images').textContent = copy('只扫描大文件', 'Scan large files only');
  $('#scan-images').onclick = () => {
    if (state.scanning) return;
    state.scanModules = 'large-files';
    state.filter = null;
    runScan();
  };
  const hint = document.createElement('span');
  hint.id = 'mode-hint';
  hint.setAttribute('role', 'status');
  $('#actionbar .sel').append(hint);
  const names = { all: copy('全部', 'All'), safe: copy('推荐', 'Recommended'), review: copy('需确认', 'Review'), archive: copy('可压缩', 'Archive'), selected: copy('已选', 'Selected') };
  for (const [id, title] of Object.entries(names)) {
    const button = document.createElement('button');
    button.textContent = title; button.dataset.lens = id;
    button.onclick = () => { lens = id; render(); };
    $('#lenses').append(button);
  }
  $('#find-item').placeholder = copy('搜索名称、类别或路径', 'Search names, categories or paths');
  $('#find-item').setAttribute('aria-label', $('#find-item').placeholder);
  $('#find-item').oninput = render;
  $('#pick-safe').textContent = copy('只选当前推荐', 'Only visible recommendations');
  $('#pick-safe').onclick = () => {
    state.selected = new Set(visibleItems.filter(recommend).map(i => i.id));
    state.mode = 'quarantine';
    $$('.seg[data-mode]').forEach(el => el.classList.toggle('active', el.dataset.mode === state.mode));
    render();
  };
  $('#pick-none').textContent = copy('全部取消', 'Clear all');
  $('#pick-none').onclick = clearSelection;
}
