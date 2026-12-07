/* CHRONO FOCUS UI. User content uses textContent and value, never HTML. */
(function () {
  'use strict';
  const C = window.ChronoCore;
  const LOCAL_SERVER_URL = 'http://127.0.0.1:24810';
  const isHttpMode = () => typeof location === 'object' && (location.protocol === 'http:' || location.protocol === 'https:') && typeof fetch === 'function';
  const isFileMode = () => typeof location === 'object' && location.protocol === 'file:' && typeof fetch === 'function';
  function detectClientOs() {
    if (typeof navigator !== 'object' || !navigator) return undefined;
    const raw = navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || '';
    return C.normalizeOs(raw);
  }
  const $ = id => document.getElementById(id);
  function updateText(id,value) { const node = $(id); if (node.textContent !== value) node.textContent = value; }
  function updateDisabled(id,value) { const node = $(id); if (node.disabled !== value) node.disabled = value; }
  function el(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined && text !== null) node.textContent = String(text);
    if (className) node.className = className;
    return node;
  }
  function button(text, action, value, className) {
    const node = el('button',text,className); node.type = 'button';
    if (action) node.dataset.action = action;
    if (value !== undefined) node.dataset.value = value;
    return node;
  }
  function field(label, control) {
    const node = el('label',undefined,'field'); node.append(document.createTextNode(label),control); return node;
  }
  function pretty(ms) {
    if (!ms) return '0m';
    const seconds = Math.floor(ms/1000), hours = Math.floor(seconds/3600), minutes = Math.floor(seconds%3600/60);
    return hours ? `${hours}h ${minutes}m` : minutes ? `${minutes}m` : seconds ? `${seconds}s` : '<1s';
  }
  const durationInput = ms => ms % 60000 === 0 ? `${ms / 60000}m` : `${ms / 1000}s`;
  function timeParts(ms, precision = 2) {
    const total = Math.floor(Math.max(0,ms)/1000), hours = Math.floor(total/3600);
    const pad = (value, width = 2) => String(value).padStart(width,'0');
    return [(hours ? pad(hours)+':' : '') + pad(Math.floor(total%3600/60))+':'+pad(total%60),
      '.'+pad(precision === 3 ? Math.floor(ms%1000) : Math.floor(ms%1000/10),precision)];
  }
  class ChronoStudyApp {
    constructor(options = {}) {
      this.storage = window.localStorage;
      this.currentOs = C.normalizeOs(options.serverOs) || detectClientOs();
      this.entryOsLoaded = false;
      this.remoteSync = false;
      this.remoteDataRevision = options.remoteDataRevision ?? null;
      this.syncQueue = Promise.resolve();
      this.syncFailed = false;
      this.unloading = false;
      this.suppressDraftSync = false;
      this.tab = 'timer'; this.focusMode = false; this.stale = false; this.raf = null;
      this.entryId = null; this.pendingImport = null; this.pendingRestore = null;
      this.audio = null; this.worker = null; this.fallbackTicker = null;
      this.lastCheckpoint = Date.now(); this.lastWall = Date.now(); this.lastMono = performance.now();
      this.noteTimers = new Map(); this.dirtyNotes = new Map();
      const hydratedDraftRaw = this.storage.getItem(C.DRAFT_KEY);
      this.load();
      this.remoteSync = Boolean(options.remoteSync);
      if (this.remoteSync) {
        if (this.remoteDataRevision === null) this.syncCommit(null,true);
        else if (hydratedDraftRaw !== this.storage.getItem(C.DRAFT_KEY)) {
          const currentDraftRaw = this.storage.getItem(C.DRAFT_KEY);
          if (currentDraftRaw) this.syncDraft(JSON.parse(currentDraftRaw));
        }
        const footer = document.querySelector?.('.app-footer');
        const osSuffix = this.currentOs ? ` · ${C.OS_LABELS[this.currentOs]}` : '';
        if (footer) footer.textContent = `Private · Synced to shared local file${osSuffix} · Back up in Preferences`;
      }
      this.bind(); this.setupTicker(); this.renderAll();
      window.addEventListener('storage', e => {
        if (e.key !== C.KEY && e.key !== C.DRAFT_KEY && e.key !== null) return;
        try {
          // A queued event from navigation can describe a revision that is no
          // longer current. Compare the current stored versions, not the event.
          const draft = this.storage.getItem(C.DRAFT_KEY);
          if (!this.store.isCurrent() || (draft ? JSON.parse(draft).revision : null) !== this.draftRevision) this.markStale();
        } catch { this.markStale(); }
      });
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) { this.renderTimer(); this.renderDiaryIfVisible(); }
        this.startFrames();
        this.flushNotes(); this.persistDraft();
      });
      window.addEventListener('pagehide', () => { this.unloading = true; this.flushNotes(); this.persistDraft(); this.unloading = false; });
      window.addEventListener('beforeunload', e => {
        this.unloading = true; this.flushNotes(); this.persistDraft(); this.unloading = false;
        if (this.dirtyNotes.size || this.draftWriteFailed) { e.preventDefault(); e.returnValue = ''; }
      });
      if (this.draft.needsReview || this.draft.legacyNotice) this.toast('Recovered draft is paused. Review it before saving.');
    }
    get data() { return this.store.data; }
    get settings() { return this.data.settings; }
    load() {
      const raw = this.storage.getItem(C.KEY); let data;
      if (raw) data = C.validate(JSON.parse(raw));
      else {
        const parse = (key, fallback) => {
          const value = this.storage.getItem(key); return value === null ? fallback : JSON.parse(value);
        };
        const value = (key, fallback) => this.storage.getItem(key) ?? fallback;
        data = C.migrate({ studyDiary: parse('chrono_study_diary_v1',{}), savedRuns: parse('chrono_focus_study_history',[]),
          customSubjects: parse('chrono_focus_custom_subjects',['Overall Work','Math','Coding','Reading']), settings: {
            theme: value('chrono_oled_theme','emerald'), precision: Number(value('chrono_oled_precision','2')),
            sound: value('chrono_oled_sound','true') === 'true', goal: Number(value('chrono_focus_daily_goal_hours','4')),
            weekStart: value('chrono_focus_week_start','monday'), dateFormat: value('chrono_focus_date_format','DD/MM'),
            chime: Number(value('chrono_focus_interval_chime','0')), idle: Number(value('chrono_focus_idle_alert','120')),
            confirm: value('chrono_focus_confirm_end', value('chrono_focus_confirm_end_session','always'))
          } });
        // Original keys are intentionally retained and never rewritten by v2.
        this.storage.setItem(C.KEY,JSON.stringify(data));
      }
      this.store = new C.Store(this.storage,data);
      this.loadDraft(); this.week = this.weekStart(new Date());
    }
    loadDraft() {
      const raw = this.storage.getItem(C.DRAFT_KEY), state = raw ? JSON.parse(raw) : null;
      this.draftRevision = state?.revision || null;
      if (state && state.documentToken === (this.data.restoreToken || 'initial')) this.draft = C.validateDraft(state,this.data);
      else if (this.data.restoredDraft) this.draft = C.validateDraft(this.data.restoredDraft,this.data);
      else if (!this.data.restoreToken && !raw && this.storage.getItem('chrono_focus_active_session')) this.draft = this.migrateDraft(JSON.parse(this.storage.getItem('chrono_focus_active_session')));
      else this.draft = C.newDraft(this.data.subjects.find(s => !s.hidden).id);
      if (this.data.sessions.some(s => s.id === this.draft.id)) this.draft = C.newDraft(this.draft.activeSubjectId);
      if (this.draft.running && (this.draft.startedAt > Date.now() || this.draft.needsReview)) { C.pause(this.draft); this.draft.needsReview = true; }
      this.persistDraft();
    }
    migrateDraft(old) {
      if (!old || !Number.isFinite(old.accumulatedTime) || old.accumulatedTime < 0 || !Array.isArray(old.laps)) throw new Error('The older active session needs recovery; its original data has been preserved.');
      const active = this.data.subjects.find(s => C.normalize(s.name) === C.normalize(old.activeSubject || 'Overall Work')) || this.data.subjects[0];
      const draft = C.newDraft(active.id);
      const delta = old.running && Number.isFinite(old.startTime) ? Math.max(0,Date.now()-old.startTime) : 0;
      const total = Math.round(old.accumulatedTime + delta);
      for (const lap of [...old.laps].reverse()) {
        if (!C.positive(Math.round(lap.duration))) throw new Error('Invalid historical draft block.');
        const sub = this.data.subjects.find(s => C.normalize(s.name) === C.normalize(lap.subject || active.name)) || active;
        draft.blocks.push({ duration: Math.round(lap.duration), subjectId: sub.id,
          date: C.dateKey(new Date(Number.isFinite(lap.timestamp) ? lap.timestamp : Date.now())), legacyCredited: true });
      }
      const completed = draft.blocks.reduce((sum,b) => sum+b.duration,0);
      draft.blockElapsed = Math.max(0,total-completed); draft.elapsed = completed+draft.blockElapsed;
      draft.legacyNotice = true; draft.needsReview = true;
      return C.validateDraft(draft,this.data);
    }
    persistDraft() {
      if (this.stale || !this.draft) return false;
      try {
        const raw = this.storage.getItem(C.DRAFT_KEY), revision = raw ? JSON.parse(raw).revision : null;
        if (revision !== this.draftRevision) { this.markStale(); return false; }
        const next = C.clone(this.draft); C.checkpoint(next);
        next.revision = C.id(); next.documentToken = this.data.restoreToken || 'initial';
        C.validateDraft(next,this.data); this.storage.setItem(C.DRAFT_KEY,JSON.stringify(next));
        this.draftRevision = next.revision; this.draftWriteFailed = false; this.lastCheckpoint = Date.now();
        if (!this.suppressDraftSync) this.syncDraft(next);
        return true;
      } catch (error) { this.draftWriteFailed = true; this.warn(`Draft could not be saved: ${error.message}. Download a backup before closing this page.`); return false; }
    }
    sendState(payload) {
      if (!this.remoteSync || typeof fetch !== 'function') return Promise.resolve();
      const body = JSON.stringify(payload);
      if (this.unloading && typeof navigator === 'object' && typeof navigator.sendBeacon === 'function') {
        try {
          const sent = navigator.sendBeacon('/api/state',new Blob([body],{type:'application/json'}));
          if (sent) {
            if (payload.mode === 'commit' && payload.data?.revision) this.remoteDataRevision = payload.data.revision;
            return Promise.resolve();
          }
        } catch { /* Fall back to fetch below. */ }
      }
      const request = () => fetch('/api/state',{method:'PUT',headers:{'Content-Type':'application/json'},body})
        .then(async res => {
          if (res.status === 409) { this.markStale('Shared file was updated elsewhere. This tab is paused. Reload before editing.'); return; }
          if (!res.ok) {
            let detail = `HTTP ${res.status}`;
            try { const err = await res.json(); if (err?.error) detail = err.error; } catch { /* Ignore non-JSON errors. */ }
            throw new Error(detail);
          }
          if (payload.mode === 'commit' && payload.data?.revision) this.remoteDataRevision = payload.data.revision;
          if (this.syncFailed && !this.stale) {
            this.syncFailed = false;
            const box = $('storageWarning'); if (box) box.hidden = true;
          }
        })
        .catch(error => {
          this.syncFailed = true;
          this.warn(`Could not sync to shared file: ${error.message}. Changes are still kept in this browser.`);
        });
      this.syncQueue = (this.syncQueue || Promise.resolve()).then(request,request);
      return this.syncQueue;
    }
    syncCommit(expectedDataRevision, includeDraft = false) {
      if (!this.remoteSync) return Promise.resolve();
      const payload = { mode:'commit', expectedDataRevision:expectedDataRevision ?? null, data:C.clone(this.data) };
      if (includeDraft) {
        const draftRaw = this.storage.getItem(C.DRAFT_KEY);
        payload.draft = draftRaw ? JSON.parse(draftRaw) : (this.draft ? C.clone(this.draft) : null);
        payload.preRestore = this.storage.getItem('chrono_focus_pre_restore');
      }
      return this.sendState(payload);
    }
    syncDraft(draft) {
      if (!this.remoteSync) return Promise.resolve();
      return this.sendState({ mode:'draft', draft:draft ? C.clone(draft) : null });
    }
    markStale(reason = 'Another tab changed your data or draft. This tab is paused. Reload before editing.') {
      if (this.stale) return;
      this.stale = true; C.pause(this.draft); this.renderTimer();
      $('activeSubject').disabled = true;
      for (const note of document.querySelectorAll('[data-note-date]')) note.readOnly = true;
      this.warn(reason,true);
    }
    warn(text, reload = false) {
      const box = $('storageWarning'); box.hidden = false; box.replaceChildren(el('span',text));
      if (reload) { const b = button('Reload'); b.addEventListener('click',() => location.reload()); box.append(b); }
      const active = [...document.querySelectorAll('dialog[open]')].pop();
      if (active) { const body = active.querySelector('.dialog-body'); body.querySelector('.dialog-warning')?.remove(); const warning = el('p',text,'notice dialog-warning'); warning.setAttribute('role','alert'); body.prepend(warning); }
    }
    mutate(change, message, undoLabel = null, rerender = true) {
      if (this.stale) { this.toast('Reload this tab before editing.'); return false; }
      try {
        if (!this.flushNotes()) return false;
        const previousRevision = this.data.revision;
        this.store.commit(change,undoLabel); this.syncCommit(previousRevision); this.updateUndo();
        if (rerender) this.renderAll(); if (message) this.toast(message); return true;
      } catch (error) { this.warn(`Changes were not saved: ${error.message}`); return false; }
    }
    setupTicker() {
      try {
        if (location.protocol === 'file:') throw new Error('Use timestamp recovery with a local ticker for direct-file mode.');
        this.worker = new Worker('worker.js');
        this.worker.onmessage = () => this.tick();
        this.worker.onerror = () => { this.worker.terminate(); this.worker = null; this.ensureFallback(); };
        this.worker.postMessage('start');
      } catch { this.ensureFallback(); }
      this.startFrames();
    }
    startFrames() {
      if (!this.draft.running || this.stale || this.tab !== 'timer' || document.hidden) {
        if (this.raf) cancelAnimationFrame(this.raf);
        this.raf = null; return;
      }
      if (this.raf) return;
      const frame = () => {
        this.raf = null;
        if (this.draft.running && !this.stale && this.tab === 'timer' && !document.hidden) { this.renderTimer(); this.startFrames(); }
      };
      this.raf = requestAnimationFrame(frame);
    }
    ensureFallback() { if (!this.fallbackTicker) this.fallbackTicker = setInterval(() => this.tick(),1000); }
    tick() {
      const now = Date.now(), mono = performance.now();
      if (this.draft.running && (now < this.lastWall || Math.abs((now-this.lastWall)-(mono-this.lastMono)) > 5000)) {
        C.pause(this.draft,now); this.draft.needsReview = true; this.persistDraft(); this.toast('Clock change or interrupted timing detected. Review this session before saving.');
      }
      this.lastWall = now; this.lastMono = mono;
      if (this.tab === 'diary' && this.diaryDate !== C.dateKey(new Date(now))) this.renderDiary();
      if (this.draft.running && this.settings.chime) {
        const bucket = Math.floor(C.draftTimes(this.draft).total/(this.settings.chime*60000));
        if (bucket > this.draft.lastChime) { this.draft.lastChime = bucket; this.tone(true); this.toast(`${bucket*this.settings.chime} minutes of study.`); }
      }
      if (this.draft.running && now-this.lastCheckpoint >= 5000) this.persistDraft(); this.renderTimer(); this.updateUndo();
    }
    tone(chime = false) {
      if (!this.settings.sound) return;
      try {
        const Audio = window.AudioContext || window.webkitAudioContext; if (!Audio) return;
        this.audio ||= new Audio(); this.audio.resume().catch(() => {});
        const oscillator = this.audio.createOscillator(), gain = this.audio.createGain(), now = this.audio.currentTime;
        oscillator.frequency.value = chime ? 660 : 440;
        gain.gain.setValueAtTime(.04,now); gain.gain.exponentialRampToValueAtTime(.001,now+(chime ? .35 : .05));
        oscillator.connect(gain); gain.connect(this.audio.destination); oscillator.start(); oscillator.stop(now+(chime ? .35 : .05));
      } catch { /* Audio availability never affects recording. */ }
    }
    subjectName(id) { return this.data.subjects.find(s => s.id === id)?.name || 'Unknown subject'; }
    subjectSelect(selected, includeHidden = false) {
      const select = el('select');
      for (const sub of this.data.subjects) if (!sub.hidden || includeHidden || sub.id === selected) {
        const option = el('option',sub.name+(sub.hidden ? ' (hidden)' : '')); option.value = sub.id; select.append(option);
      }
      select.value = selected; return select;
    }
    weekStart(date) { const day = new Date(date); day.setHours(0,0,0,0); day.setDate(day.getDate()-((day.getDay()+(this.settings.weekStart === 'monday' ? 6 : 0))%7)); return day; }
    weekLabel(today = new Date()) {
      const current = this.weekStart(today), viewed = this.weekStart(this.week);
      // Compare calendar dates so daylight-saving changes cannot shift the week count.
      const calendarDay = date => Date.UTC(date.getFullYear(),date.getMonth(),date.getDate());
      const offset = Math.round((calendarDay(viewed)-calendarDay(current))/(7*86400000));
      if (!offset) return 'This week';
      if (offset === -1) return 'Last week';
      if (offset === 1) return 'Next week';
      return offset < 0 ? `${-offset} weeks ago` : `In ${offset} weeks`;
    }
    displayDate(key) { const [,m,d] = key.split('-'); return this.settings.dateFormat === 'MM/DD' ? `${m}/${d}` : `${d}/${m}`; }
    renderAll() {
      document.documentElement.dataset.theme = this.settings.theme;
      const picker = this.subjectSelect(this.draft.activeSubjectId); $('activeSubject').replaceChildren(...picker.children); $('activeSubject').value = this.draft.activeSubjectId;
      this.renderTimer(); this.renderBlocks(); this.renderDiaryIfVisible();
      if ($('settingsModal').open) { this.renderSubjects(); this.renderSettings(); }
      if ($('historyModal').open) this.renderHistory();
    }
    renderTimer() {
      const {total,block} = C.draftTimes(this.draft), parts = timeParts(total,this.settings.precision);
      if (this.tab === 'timer' && !document.hidden) {
        updateText('primaryTime',parts[0]); updateText('millisTime',parts[1]);
        if (document.body.classList.contains('running') !== this.draft.running) document.body.classList.toggle('running',this.draft.running);
        updateText('statusPill',this.stale ? 'Paused — reload required' : this.draft.running ? 'Studying' : total ? 'Paused' : 'Ready to study');
        updateText('btnStart',this.draft.running ? 'Pause study' : total ? 'Resume study' : 'Start study');
        updateDisabled('btnStart',this.stale); updateDisabled('btnLap',!this.draft.running || this.stale); updateDisabled('btnReset',!total || this.stale);
        updateText('blockPreview',total ? `Block ${this.draft.blocks.length+1} · ${pretty(block)} · Draft, not saved yet` : 'Blocks stay in a draft until you save.');
      }
      const title = this.draft.running ? `${parts[0]} · ${this.subjectName(this.draft.activeSubjectId)} · CHRONO FOCUS` : 'CHRONO FOCUS'; if (document.title !== title) document.title = title;
    }
    renderBlocks() {
      const body = $('blocksBody'); body.replaceChildren(); $('blockCount').textContent = this.draft.blocks.length;
      if (!$('blocksDetails').open) return;
      for (const [i,b] of this.draft.blocks.entries()) {
        const row = el('tr');
        const completed = [this.displayDate(b.date), b.os ? this.osLabel(b.os) : null, b.legacyCredited ? 'already recorded' : null].filter(Boolean).join(' · ');
        row.append(el('td',i+1),el('td',this.subjectName(b.subjectId)),el('td',pretty(b.duration)),el('td',completed)); body.append(row);
      }
      if (!this.draft.blocks.length) { const row = el('tr'), cell = el('td','No completed draft blocks.'); cell.colSpan = 4; row.append(cell); body.append(row); }
      $('copyBlocks').disabled = !this.draft.blocks.length; $('exportCsv').disabled = !this.draft.blocks.length;
    }
    osLabel(os) { return C.OS_LABELS[os] || ''; }
    osBreakdownText(entries) {
      return C.osBreakdown(entries).map(part => `${part.label} ${pretty(part.duration)}`).join(' · ');
    }
    osBreakdownUI(entries, extraClass = '') {
      const parts = C.osBreakdown(entries);
      if (!parts.length) return null;
      const box = el('div', undefined, extraClass ? `os-breakdown ${extraClass}` : 'os-breakdown');
      for (const part of parts) box.append(el('span', `${part.label} ${pretty(part.duration)}`, `os-pill os-pill-${part.os}`));
      return box;
    }
    entriesUI(entries, legacyBlocks = null) {
      const list = el('div');
      if (legacyBlocks) { for (const b of legacyBlocks) list.append(el('p',`${this.subjectName(b.subjectId)} · ${pretty(b.duration)}`,'muted')); return list; }
      for (const entry of entries) {
        const row = el('div',undefined,'entry-row'), description = el('div',undefined,'entry-description');
        const sourceText = entry.source === 'legacy' ? 'Legacy daily total' : entry.source === 'sync' ? 'Synced note' : entry.source;
        const meta = [this.displayDate(entry.date), sourceText, entry.os ? this.osLabel(entry.os) : null].filter(Boolean).join(' · ');
        description.append(el('span',`${this.subjectName(entry.subjectId)} · ${pretty(entry.duration)}`),el('small',meta));
        if (this.settings.showTimeRanges) description.append(el('small',this.timeRange(entry),'entry-time-range'));
        const actions = el('div',undefined,'row-actions'); actions.append(button('Edit','edit-entry',entry.id),button('Delete','delete-entry',entry.id,'danger')); row.append(description,actions); list.append(row);
      }
      if (!entries.length) list.append(el('p','No saved study entries.','muted')); return list;
    }
    timeRange(entry) {
      if (!entry.startedAt || !entry.endedAt) return 'Time range not recorded';
      const start = new Date(entry.startedAt), end = new Date(entry.endedAt);
      const clock = date => date.toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit'});
      const sameDay = C.dateKey(start) === C.dateKey(end) && C.dateKey(start) === entry.date;
      return `${sameDay ? clock(start) : this.displayDate(C.dateKey(start))+' '+clock(start)} – ${sameDay ? clock(end) : this.displayDate(C.dateKey(end))+' '+clock(end)}`;
    }
    bindEntryDetails(details, entries, legacyBlocks = null) {
      let content = null;
      const update = () => {
        if (details.open && !content) { content = this.entriesUI(entries,legacyBlocks); details.append(content); }
        else if (!details.open && content) { content.remove(); content = null; }
      };
      details.addEventListener('toggle',update); update();
    }
    groupedEntriesUI(entries, expanded = new Set()) {
      const list = el('div',undefined,'subject-entries'), groups = new Map();
      for (const entry of entries) {
        if (!groups.has(entry.subjectId)) groups.set(entry.subjectId,[]);
        groups.get(entry.subjectId).push(entry);
      }
      for (const [subjectId,items] of groups) {
        const group = el('details',undefined,'entry-group'); group.dataset.detail = `subject-${items[0].date}-${subjectId}`; group.open = expanded.has(group.dataset.detail);
        const summary = el('summary'), description = el('span',undefined,'group-description');
        description.append(el('strong',this.subjectName(subjectId)),el('small',`${items.length} ${items.length === 1 ? 'entry' : 'entries'} · View details`));
        const osSummary = this.osBreakdownUI(items);
        if (osSummary) description.append(osSummary);
        if (this.settings.showTimeRanges) {
          const timed = items.filter(item => item.startedAt && item.endedAt), missing = items.length-timed.length;
          const ranges = timed.map(item => this.timeRange(item));
          if (missing) ranges.push(`${missing} ${missing === 1 ? 'entry' : 'entries'} without recorded times`);
          description.append(el('small',ranges.join(' · '),'entry-time-range'));
        }
        summary.append(description,el('span',pretty(items.reduce((total,item) => total+item.duration,0)),'group-total'));
        group.append(summary); this.bindEntryDetails(group,items); list.append(group);
      }
      if (!entries.length) list.append(el('p','No saved study entries.','muted'));
      return list;
    }
    renderDiaryIfVisible() { if (this.tab === 'diary') this.renderDiary(); }
    renderDiary() {
      this.diaryDate = C.dateKey();
      $('goalsToggle').setAttribute('aria-checked',String(this.settings.showGoals));
      $('timeRangesToggle').setAttribute('aria-checked',String(this.settings.showTimeRanges));
      const expanded = $('daysList').children.length ? new Set([...$('daysList').querySelectorAll('details[open]')].map(n => n.dataset.detail)) : this.diaryExpanded || new Set();
      const focused = document.activeElement?.dataset.noteDate;
      const start = focused ? document.activeElement.selectionStart : null, end = focused ? document.activeElement.selectionEnd : null;
      const days = $('daysList'), summary = C.weekSummary(this.data,this.week), bySubject = summary.bySubject;
      days.replaceChildren(); let lastKey;
      for (let i=0;i<7;i++) {
        const date = new Date(this.week); date.setDate(date.getDate()+i); const key = C.dateKey(date); lastKey = key;
        const {total,bySubject: subjects,entries} = summary.days[i];
        const card = el('article',undefined,'day-card'); card.dataset.date = key;
        const header = el('div',undefined,'day-header'), name = el('div');
        name.append(el('h3',date.toLocaleDateString('en',{weekday:'long'})),el('span',this.displayDate(key),'muted'));
        if (key === C.dateKey()) { name.append(el('span','TODAY','today-label')); card.classList.add('is-today'); }
        const dayTotal = el('span',pretty(total),'day-total'); if (!total) dayTotal.classList.add('is-empty');
        header.append(name,dayTotal); card.append(header);
        const dayOs = this.osBreakdownUI(entries,'day-os-summary');
        if (dayOs) card.append(dayOs);
        if (this.settings.showGoals) {
          const goal = el('div',undefined,'day-goal'), progress = el('progress'); progress.max = this.settings.goal*3600000; progress.value = total; progress.setAttribute('aria-label',`Daily goal for ${key}`);
          goal.append(progress,el('span',`${pretty(total)} / ${this.settings.goal}h goal`,'muted')); card.append(goal);
        }
        const badges = el('div',undefined,'day-subjects');
        for (const [sid,ms] of subjects) {
          const badge = el('span',`${this.subjectName(sid)} ${pretty(ms)} `), remove = button('×','clear-subject',sid);
          remove.dataset.date = key; remove.setAttribute('aria-label',`Remove ${this.subjectName(sid)} time from ${key}`);
          badge.append(remove); badges.append(badge);
        } card.append(badges);
        const entrySection = el('section',undefined,'day-entries'), entryHeader = el('div',undefined,'entries-header');
        entryHeader.append(el('h4',`Entries · ${entries.length}`),button('+ Add time','add-entry',key,'add-time'));
        entrySection.append(entryHeader,this.groupedEntriesUI(entries,expanded)); card.append(entrySection);
        const notes = el('details',undefined,'day-notes'); notes.dataset.detail = `notes-${key}`; notes.open = expanded.has(notes.dataset.detail);
        const noteText = this.dirtyNotes.has(key) ? this.dirtyNotes.get(key) : this.data.notes[key] || '';
        const noteSummary = el('summary'), save = el('span',this.dirtyNotes.has(key) ? 'Unsaved notes' : noteText.trim() ? 'Has notes' : 'Add a note','note-hint'); save.dataset.saveDate = key; save.setAttribute('role','status');
        noteSummary.append(el('span','Daily notes'),save); notes.append(noteSummary);
        const note = el('textarea'); note.value = noteText; note.dataset.noteDate = key; note.setAttribute('aria-label',`Notes for ${date.toLocaleDateString('en',{weekday:'long'})} ${key}`); note.placeholder = 'Study notes, topics, or 45m Math…'; notes.append(note);
        const footer = el('div',undefined,'day-footer');
        const actions = el('details',undefined,'day-actions'); actions.dataset.detail = `actions-${key}`; actions.open = expanded.has(actions.dataset.detail);
        const tools = el('div',undefined,'detail-tools'); tools.append(button('Sync notes','sync-notes',key),button('Stamp summary','stamp',key),button('Clear time','clear-day',key,'danger'));
        card.append(notes);
        actions.append(el('summary','Day actions'),tools); footer.append(actions); card.append(footer); days.append(card);
      }
      $('weekTitle').textContent = `${this.displayDate(C.dateKey(this.week))} – ${this.displayDate(lastKey)} · ${this.week.getFullYear()}`;
      const weekLabel = this.weekLabel();
      $('todayWeek').textContent = weekLabel;
      $('todayWeek').setAttribute('aria-label',`${weekLabel}. Go to this week`);
      const average = summary.average;
      $('weekTotal').textContent = pretty(summary.total);
      const weekOsText = this.osBreakdownText(summary.days.flatMap(day => day.entries));
      $('weekOsBreakdown').textContent = weekOsText; $('weekOsBreakdown').hidden = !weekOsText;
      $('weekAverage').textContent = average.average === null ? '—' : pretty(average.average);
      $('weekAverage').title = average.days ? `Average over ${average.days} ${average.days === 1 ? 'day' : 'days'}, through today` : 'This week has not started yet';
      const top = [...bySubject].sort((a,b) => b[1]-a[1])[0]; $('weekTop').textContent = top ? this.subjectName(top[0]) : '—';
      const best = summary.best;
      $('weekBest').textContent = best ? new Date(best.date+'T12:00:00').toLocaleDateString('en',{weekday:'long'}) : '—';
      $('weekBestTime').textContent = best ? pretty(best.total) : ''; $('weekBestTime').hidden = !best;
      if (focused) { const note = [...days.querySelectorAll('textarea')].find(n => n.dataset.noteDate === focused); if (note) { note.focus(); note.setSelectionRange(start,end); } }
    }
    renderSubjects() {
      const list = $('settingsSubjects'); list.replaceChildren();
      for (const sub of this.data.subjects.filter(s => !s.hidden)) {
        const row = el('div',undefined,'subject-row'), actions = el('div',undefined,'row-actions'); actions.append(button('Rename','rename-subject',sub.id),button('Remove','remove-subject',sub.id)); row.append(el('span',sub.name),actions); list.append(row);
      }
    }
    renderSettings() {
      for (const key of Object.keys(C.DEFAULTS)) $('setting'+key[0].toUpperCase()+key.slice(1)).value = String(this.settings[key]);
      $('recoveryButton').hidden = !this.storage.getItem('chrono_focus_pre_restore');
    }
    renderHistory() {
      const list = $('historyList'); list.replaceChildren();
      const bySession = new Map();
      for (const entry of this.data.entries) if (entry.sessionId) {
        if (!bySession.has(entry.sessionId)) bySession.set(entry.sessionId,[]);
        bySession.get(entry.sessionId).push(entry);
      }
      let visible = 0;
      for (const session of this.data.sessions) {
        const entries = bySession.get(session.id) || [];
        // Keep saved IDs in storage to prevent replaying an old recovered draft.
        if (!session.legacy && !entries.length) continue;
        visible++;
        const total = session.legacy ? session.total : entries.reduce((sum,e) => sum+e.duration,0);
        const visibleDefault = this.data.subjects.find(s => !s.hidden)?.id || this.draft.activeSubjectId;
        const candidate = entries[0]?.subjectId || session.subjectId;
        const first = this.data.subjects.some(s => s.id === candidate && !s.hidden) ? candidate : visibleDefault;
        const item = el('article',undefined,'history-item'); item.append(el('h3',session.legacy ? `Historical session · ${session.label || 'Unknown date'}` : new Date(session.createdAt).toLocaleString()),el('p',`${pretty(total)} · ${entries.length || session.blocks?.length || 0} blocks`));
        if (session.legacy) item.append(el('p','Historical archive only. Its time is already represented by migrated diary totals.','muted'));
        const details = el('details'); details.append(el('summary','View / edit entries'));
        this.bindEntryDetails(details,entries,session.legacy ? session.blocks : null); item.append(details);
        const tools = el('div',undefined,'detail-tools'); tools.append(button('Start new session','new-session',first),button('Delete session','delete-session',session.id,'danger')); item.append(tools); list.append(item);
      }
      if (!visible) list.append(el('p','Saved sessions will appear here.','muted')); $('clearHistory').disabled = !visible;
    }
    toggleTimer() {
      if (this.stale) return;
      if (this.draft.running) C.pause(this.draft);
      else { this.draft.running = true; this.draft.startedAt = Date.now(); this.lastWall = Date.now(); this.lastMono = performance.now(); this.draft.lastChime = this.settings.chime ? Math.floor(this.draft.elapsed/(this.settings.chime*60000)) : 0; }
      this.persistDraft(); this.startFrames(); this.renderTimer(); this.tone();
    }
    nextBlock() {
      if (this.stale || !this.draft.running) return;
      const kept = C.closeBlock(this.draft,Date.now(),this.currentOs); this.persistDraft(); this.renderTimer(); this.renderBlocks(); this.tone();
      this.toast(kept ? 'Block added to the draft.' : 'Block under 2 minutes discarded.');
    }
    chooseSubject(sid) {
      if (this.stale || sid === this.draft.activeSubjectId || !this.data.subjects.some(s => s.id === sid && !s.hidden)) return;
      const hadTime = C.draftTimes(this.draft).block > 0, kept = C.closeBlock(this.draft,Date.now(),this.currentOs);
      this.draft.activeSubjectId = sid; this.persistDraft(); this.renderAll();
      if (hadTime && !kept) this.toast('Previous subject’s block under 2 minutes discarded.');
    }
    endSession() {
      if (this.stale || !C.draftTimes(this.draft).total) return;
      C.pause(this.draft); C.closeBlock(this.draft,Date.now(),this.currentOs); this.persistDraft(); this.renderBlocks(); this.reviewBlocks = C.clone(this.draft.blocks.filter(b => !b.legacyCredited));
      if (!this.reviewBlocks.some(block => block.duration >= C.MIN_BLOCK_MS)) {
        if (this.resetDraft()) this.toast('Blocks under 2 minutes discarded. No study time saved.');
        return;
      }
      if (this.settings.confirm === 'auto' && !this.draft.needsReview && !this.draft.legacyNotice) { this.saveSession(false); return; }
      this.showReview();
    }
    showReview() {
      $('reviewTotal').textContent = pretty(this.reviewBlocks.reduce((sum,b) => sum+b.duration,0)); const warnings = [];
      if (this.draft.legacyNotice) warnings.push('Recovered older draft: completed blocks were already recorded by the old app. Only new or unfinished time will be saved here. Historical blocks remain in the draft log.');
      if (this.draft.needsReview) warnings.push('Recovered or interrupted timing: verify the actual study duration.');
      if (this.settings.idle && this.draft.elapsed > this.settings.idle*60000) warnings.push('This session exceeds your review-warning threshold. Adjust time if you forgot to pause.');
      $('reviewWarning').textContent = warnings.join('\n'); $('reviewWarning').hidden = !warnings.length; $('adjustTotal').value = ''; $('reviewError').textContent = ''; this.renderReview(); this.open('reviewModal');
    }
    renderReview() {
      $('reviewBlocks').replaceChildren(); this.reviewBlocks.forEach((block,index) => {
        const row = el('div',undefined,'review-block'); row.append(el('h3',`Block ${index+1}${block.os ? ' · ' + this.osLabel(block.os) : ''}`));
        const select = this.subjectSelect(block.subjectId,true); select.dataset.reviewSubject = index;
        const date = el('input'); date.type = 'date'; date.value = block.date; date.dataset.reviewDate = index;
        const duration = el('input'); duration.value = durationInput(block.duration); duration.dataset.reviewDuration = index;
        row.append(field('Subject',select),field('Date',date),field('Duration',duration)); $('reviewBlocks').append(row);
      });
      if (!this.reviewBlocks.length) $('reviewBlocks').append(el('p','No new time to save. Discard this recovered draft to finish.','muted'));
    }
    saveSession(readInputs = true) {
      try {
        const blocks = C.clone(this.reviewBlocks);
        if (readInputs) {
          blocks.forEach((b,i) => {
            b.subjectId = document.querySelector(`[data-review-subject="${i}"]`).value; b.date = document.querySelector(`[data-review-date="${i}"]`).value; b.duration = C.duration(document.querySelector(`[data-review-duration="${i}"]`).value);
            if (!b.duration || !C.validDate(b.date)) throw new Error('Every block needs a valid date and positive duration.');
          });
          if ($('adjustTotal').value.trim()) {
            const total = C.duration($('adjustTotal').value); if (!total) throw new Error('Enter a valid whole-session duration.');
            const values = C.allocate(total,blocks.map(b => b.duration)); blocks.forEach((b,i) => b.duration = values[i]);
          }
        }
        const kept = blocks.filter(block => block.duration >= C.MIN_BLOCK_MS);
        if (!kept.length) {
          if (this.resetDraft()) { this.close('reviewModal'); this.toast('Blocks under 2 minutes discarded. No study time saved.'); }
          return;
        }
        if (!this.mutate(data => C.commitSession(data,this.draft.id,kept),null)) return;
        this.resetDraft(true); this.close('reviewModal'); this.toast(kept.length < blocks.length ? 'Session saved. Blocks under 2 minutes discarded.' : 'Session saved once to your notebook.');
      } catch (error) { if (!readInputs) this.showReview(); $('reviewError').textContent = error.message; }
    }
    resetDraft(committed = false) {
      const previous = this.draft; this.draft = C.newDraft(previous.activeSubjectId);
      const saved = this.persistDraft();
      if (!saved && !committed) this.draft = previous;
      this.renderAll(); return saved;
    }
    discard() { if (this.stale || !this.resetDraft()) return; this.close('reviewModal'); this.toast('Draft discarded. Saved diary totals are unchanged.'); }
    openEntry(date, entryId = null) {
      const entry = entryId ? this.data.entries.find(e => e.id === entryId) : null; this.entryId = entryId;
      $('entryTitle').textContent = entry ? 'Edit study entry' : 'Add study time'; $('entryDate').value = entry?.date || date;
      const picker = this.subjectSelect(entry?.subjectId || this.draft.activeSubjectId,true); $('entrySubject').replaceChildren(...picker.children); $('entrySubject').value = entry?.subjectId || this.draft.activeSubjectId;
      $('entryDuration').value = entry ? durationInput(entry.duration) : '';
      this.entryOsLoaded = true; $('entryOs').value = entry ? (entry.os || '') : (this.currentOs || '');
      $('entryError').textContent = ''; this.open('entryModal'); $('entryDuration').focus();
    }
    saveEntry(event) {
      event.preventDefault(); const raw = $('entryDuration').value, direct = C.duration(raw);
      const parsed = direct ? null : C.studyLine(raw,this.data.subjects.map(s => s.name));
      const duration = direct || (parsed?.kind === 'entry' ? parsed.duration : null), date = $('entryDate').value;
      const selectedOs = C.normalizeOs($('entryOs').value);
      let sid = $('entrySubject').value;
      if (!duration || !C.validDate(date)) { $('entryError').textContent = 'Enter a valid date and positive duration.'; return; }
      if (this.mutate(data => {
        if (parsed?.kind === 'entry' && parsed.subject !== 'Overall Work') sid = C.subject(data,parsed.subject).id;
        if (this.entryId) {
          const entry = data.entries.find(e => e.id === this.entryId);
          if (!entry) throw new Error('Entry no longer exists.');
          if (entry.startedAt && entry.endedAt) {
            const span = Date.parse(entry.endedAt) - Date.parse(entry.startedAt);
            if (!Number.isFinite(span) || duration > span) {
              delete entry.startedAt;
              delete entry.endedAt;
            }
          }
          Object.assign(entry,{duration,date,subjectId:sid});
          if (this.entryOsLoaded || selectedOs) {
            if (selectedOs) entry.os = selectedOs;
            else delete entry.os;
          }
        }
        else {
          const entryOs = selectedOs || (!this.entryOsLoaded ? this.currentOs : undefined);
          data.entries.push({id:C.id(),date,subjectId:sid,duration,source:'manual',...(entryOs ? {os:entryOs} : {})});
        }
      },'Study entry saved.')) { this.entryOsLoaded = false; this.close('entryModal'); }
    }
    editSubject(sid) {
      this.renamingSubject = sid; $('renameSubjectName').value = this.subjectName(sid); $('subjectError').textContent = '';
      this.open('subjectModal'); $('renameSubjectName').focus();
    }
    renameSubject(event) {
      event.preventDefault(); const name = $('renameSubjectName').value.trim(), sid = this.renamingSubject;
      if (!name || name.length > 100) { $('subjectError').textContent = 'Use a name between 1 and 100 characters.'; return; }
      if (this.data.subjects.some(s => s.id !== sid && C.normalize(s.name) === C.normalize(name))) { $('subjectError').textContent = 'That subject name already exists.'; return; }
      if (this.mutate(data => { data.subjects.find(s => s.id === sid).name = name; },null)) { this.close('subjectModal'); this.toast('Subject renamed.'); }
    }
    removeSubject(sid) {
      if (this.data.subjects.filter(s => !s.hidden).length <= 1) { this.toast('Keep at least one selectable subject.'); return; }
      if (!this.mutate(data => { data.subjects.find(s => s.id === sid).hidden = true; },'Subject removed from selection. Its history is retained.')) return;
      if (this.draft.activeSubjectId === sid) this.chooseSubject(this.data.subjects.find(s => !s.hidden).id);
    }
    addSubject(name) { let sid; if (this.mutate(data => { sid = C.subject(data,name).id; },'Subject ready.')) this.chooseSubject(sid); }
    scheduleNote(date, value) {
      if (this.stale) return;
      this.dirtyNotes.set(date,value); clearTimeout(this.noteTimers.get(date));
      const label = [...document.querySelectorAll('[data-save-date]')].find(n => n.dataset.saveDate === date); if (label) label.textContent = 'Saving…';
      this.noteTimers.set(date,setTimeout(() => this.flushNotes(),400)); this.invalidateSync(); this.updateUndo();
    }
    flushNotes() {
      if (!this.dirtyNotes.size) return true; if (this.stale) return false;
      try {
        const previousRevision = this.data.revision;
        this.store.commit(data => { for (const [date,note] of this.dirtyNotes) data.notes[date] = note; });
        this.syncCommit(previousRevision);
        for (const [date] of this.dirtyNotes) {
          clearTimeout(this.noteTimers.get(date)); const label = [...document.querySelectorAll('[data-save-date]')].find(n => n.dataset.saveDate === date); if (label) label.textContent = this.dirtyNotes.get(date).trim() ? 'Has notes' : 'Add a note';
        }
        this.dirtyNotes.clear(); this.noteTimers.clear(); this.updateUndo(); return true;
      } catch (error) {
        for (const label of document.querySelectorAll('[data-save-date]')) if (this.dirtyNotes.has(label.dataset.saveDate)) label.textContent = 'Unsaved notes';
        this.warn(`Notes are still unsaved: ${error.message}. Download a backup before closing.`); return false;
      }
    }
    showSync(date) {
      if (!this.flushNotes()) return;
      this.syncDate = date; this.syncText = this.data.notes[date] || ''; this.pendingSync = C.syncEntries(this.data,date,this.syncText); $('syncPreview').replaceChildren();
      if (this.pendingSync.errors.length) $('syncPreview').append(el('p',this.pendingSync.errors.join('\n'),'form-error'));
      this.previewEntries($('syncPreview'),this.pendingSync.entries,date); $('applySync').disabled = !!this.pendingSync.errors.length; this.open('syncModal');
    }
    invalidateSync() { this.pendingSync = null; $('applySync').disabled = true; }
    applySync() {
      if (!this.pendingSync || this.syncText !== (this.data.notes[this.syncDate] || '')) { this.toast('Notes changed. Preview again.'); return; }
      if (this.mutate(data => C.applySync(data,this.syncDate,this.pendingSync,this.currentOs),'Note-generated entries updated.')) this.close('syncModal');
    }
    previewEntries(container, entries, date) {
      for (const e of entries) container.append(el('div',`${this.displayDate(date)} · ${e.subject} · ${pretty(e.duration)}`,'preview-row'));
      if (!entries.length) container.append(el('p',`${this.displayDate(date)} · No new duration entries.`,'muted'));
    }
    invalidateImport() { this.pendingImport = null; $('applyImport').disabled = true; $('importPreview').textContent = 'Preview before importing.'; }
    previewImport() {
      this.pendingImport = C.parseImport($('importText').value,Number($('importYear').value),this.settings.dateFormat,this.data.subjects.map(s => s.name));
      const container = $('importPreview'); container.replaceChildren();
      if (this.pendingImport.errors.length) container.append(el('p',this.pendingImport.errors.join('\n'),'form-error'));
      const keys = Object.keys(this.pendingImport.days); if (!keys.length) container.append(el('p','No dates found.','muted'));
      for (const date of keys) { this.previewEntries(container,this.pendingImport.days[date].entries,date); const notes = this.pendingImport.days[date].notes.filter(line => C.studyLine(line).kind !== 'entry'); if (notes.length) container.append(el('p',notes.join(' · '),'muted')); }
      if (this.data.imports.some(b => b.signature === this.pendingImport.signature)) container.append(el('p','Already imported. Applying again will add nothing.','muted'));
      $('applyImport').disabled = !keys.length || !!this.pendingImport.errors.length;
    }
    applyImport() {
      if (!this.pendingImport) return; let added;
      if (this.mutate(data => { added = C.applyImport(data,this.pendingImport); },null)) {
        const first = Object.keys(this.pendingImport.days).sort()[0]; this.week = this.weekStart(new Date(first+'T12:00:00')); this.close('importModal'); this.switchTab('diary'); this.toast(added ? 'Diary imported.' : 'Already imported; no time added.');
      }
    }
    backupObject() {
      const data = C.clone(this.data); for (const [date,note] of this.dirtyNotes) data.notes[date] = note;
      const draft = C.clone(this.draft); C.checkpoint(draft); delete data.restoredDraft;
      return {...data,draft,exportedAt:new Date().toISOString()};
    }
    download(name,text,type = 'text/plain') {
      const url = URL.createObjectURL(new Blob([text],{type})), link = el('a'); link.href = url; link.download = name; document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url),1000);
    }
    async readBackup(file) {
      if (!file) return;
      if (C.draftTimes(this.draft).total || this.dirtyNotes.size) { this.toast('Save or discard the active session and save your notes before restoring.'); return; }
      try {
        this.pendingRestore = C.backup(JSON.parse(await file.text())); const pending = this.pendingRestore;
        if (pending.draft) { C.pause(pending.draft); pending.draft.needsReview ||= pending.draft.elapsed > 0; }
        const data = pending.data;
        $('restorePreview').textContent = `${data.entries.length} study entries, ${data.sessions.length} sessions, ${Object.keys(data.notes).length} notebook days, ${data.subjects.length} subjects${pending.draft?.elapsed ? ', plus a paused draft' : ''}.`;
        $('restoreError').textContent = ''; this.close('settingsModal'); this.open('restoreModal');
      } catch (error) { this.toast(`Backup not restored: ${error.message}`); }
    }
    confirmRestore() {
      if (!this.pendingRestore) return;
      if (C.draftTimes(this.draft).total || this.dirtyNotes.size || this.stale) { $('restoreError').textContent = 'Resolve the active session or reload changed data before restoring.'; return; }
      try {
        const pending = this.pendingRestore, previousRevision = this.data.revision;
        this.storage.setItem('chrono_focus_pre_restore',JSON.stringify(this.backupObject()));
        this.store.commit(data => {
          for (const key of Object.keys(data)) delete data[key];
          Object.assign(data,C.clone(pending.data),{restoreToken:C.id(),restoredDraft:pending.draft});
        });
        this.suppressDraftSync = true;
        try { this.loadDraft(); } finally { this.suppressDraftSync = false; }
        this.syncCommit(previousRevision,true);
        this.week = this.weekStart(new Date()); this.updateUndo(); this.renderAll(); this.close('restoreModal'); this.pendingRestore = null; this.toast('Backup restored. Previous data is available in Preferences.');
      } catch (error) { $('restoreError').textContent = `Restore did not complete: ${error.message}`; }
    }
    updateUndo() {
      if (this.store.undo && Date.now() > this.store.undo.until) this.store.undo = null;
      const available = this.store.undo && Date.now() <= this.store.undo.until && !this.dirtyNotes.size && !this.stale;
      $('undoBar').hidden = !available; if (available) { $('undoLabel').textContent = this.store.undo.label; $('toast').hidden = true; }
    }
    undo() { try { const previousRevision = this.data.revision; this.store.undoLast(); this.syncCommit(previousRevision); this.updateUndo(); this.renderAll(); this.toast('Deletion undone.'); } catch (error) { this.toast(error.message); } }
    switchTab(tab) {
      if (!this.flushNotes()) return; if (tab === 'diary' && this.focusMode) this.toggleFocus(); this.tab = tab;
      for (const name of ['timer','diary']) { const selected = name === tab, title = name[0].toUpperCase()+name.slice(1); $('view'+title).hidden = !selected; $('tab'+title).setAttribute('aria-selected',String(selected)); $('tab'+title).tabIndex = selected ? 0 : -1; }
      if (tab === 'diary') this.renderDiary();
      else {
        this.diaryExpanded = new Set([...$('daysList').querySelectorAll('details[open]')].map(n => n.dataset.detail));
        $('daysList').replaceChildren(); this.renderTimer();
      }
      this.startFrames();
    }
    toggleFocus() {
      if (!this.focusMode && this.tab !== 'timer') this.switchTab('timer'); this.focusMode = !this.focusMode; document.body.classList.toggle('focus-view',this.focusMode);
      $('focusToggle').textContent = this.focusMode ? 'Exit focus view' : 'Focus view'; $('focusToggle').setAttribute('aria-pressed',String(this.focusMode));
    }
    open(id) {
      if (!this.flushNotes()) return;
      const dialog = $(id);
      if (!dialog.open) {
        if (id === 'settingsModal') { this.renderSubjects(); this.renderSettings(); }
        if (id === 'historyModal') this.renderHistory();
        dialog.returnFocus = document.activeElement; dialog.showModal();
      }
    }
    close(id) {
      const dialog = $(id); if (!dialog.open) return;
      const returnFocus = dialog.returnFocus; dialog.returnFocus = null; dialog.close();
      if (id === 'historyModal') $('historyList').replaceChildren();
      if (id === 'settingsModal') $('settingsSubjects').replaceChildren();
      if (returnFocus?.isConnected) returnFocus.focus();
      else {
        const parent = [...document.querySelectorAll('dialog[open]')].pop();
        const trigger = returnFocus?.dataset;
        const replacement = trigger?.action ? [...document.querySelectorAll('button[data-action]')].find(node => node.dataset.action === trigger.action && node.dataset.value === trigger.value) : null;
        (parent?.querySelector('button') || replacement || $(this.tab === 'timer' ? 'tabTimer' : 'tabDiary')).focus();
      }
    }
    toast(text) {
      const active = [...document.querySelectorAll('dialog[open]')].pop();
      if (active) {
        let status = active.querySelector('.dialog-status');
        if (!status) { status = el('p',undefined,'muted dialog-status'); status.setAttribute('role','status'); active.querySelector('.dialog-body').prepend(status); }
        status.textContent = text;
      }
      $('toast').textContent = text; $('toast').hidden = false; clearTimeout(this.toastTimer); this.toastTimer = setTimeout(() => $('toast').hidden = true,5000);
    }
    async copy(text) { try { await navigator.clipboard.writeText(text); this.toast('Copied.'); } catch { this.download('chrono-copy.txt',text); this.toast('Clipboard unavailable. Downloaded text instead.'); } }
    blocksText(csv = false) {
      const escape = text => '"'+String(text).replace(/"/g,'""')+'"';
      const rows = this.draft.blocks.map((b,i) => csv ? [i+1,this.subjectName(b.subjectId),b.duration,b.date].map(escape).join(',') : `${i+1}. ${this.subjectName(b.subjectId)} · ${pretty(b.duration)} · ${b.date}`);
      return (csv ? 'Block,Subject,DurationMs,Date\n' : 'Draft study blocks\n')+rows.join('\n');
    }
    weekText() {
      const lines = ['# Study week'];
      for (let i=0;i<7;i++) {
        const date = new Date(this.week); date.setDate(date.getDate()+i);
        const key = C.dateKey(date), totals = C.totals(this.data,key);
        const dayEntries = this.data.entries.filter(e => e.date === key);
        lines.push('',`## ${date.toLocaleDateString('en',{weekday:'long'})} ${key}`,`Total: ${pretty(totals.total)}`);
        for (const [sid,ms] of totals.bySubject) {
          const osText = this.osBreakdownText(dayEntries.filter(e => e.subjectId === sid));
          lines.push(`- ${this.subjectName(sid)}: ${pretty(ms)}${osText ? ` (${osText})` : ''}`);
        }
        if (this.data.notes[key]) lines.push('',this.data.notes[key]);
      }
      return lines.join('\n');
    }
    handleAction(action,value,date) {
      if (this.stale) { this.toast('Reload this tab before editing.'); return; }
      switch (action) {
        case 'add-entry': this.openEntry(value); break;
        case 'edit-entry': this.openEntry(null,value); break;
        case 'delete-entry': this.mutate(data => { data.entries = data.entries.filter(e => e.id !== value); },null,'Study entry deleted'); break;
        case 'clear-day': this.mutate(data => { data.entries = data.entries.filter(e => e.date !== value); },null,'Day’s study time cleared'); break;
        case 'clear-subject': this.mutate(data => { data.entries = data.entries.filter(e => !(e.date === date && e.subjectId === value)); },null,'Subject time removed'); break;
        case 'rename-subject': this.editSubject(value); break;
        case 'remove-subject': this.removeSubject(value); break;
        case 'sync-notes': this.showSync(value); break;
        case 'stamp': { const totals = C.totals(this.data,value), text = `[Study summary] ${[...totals.bySubject].map(([sid,ms]) => this.subjectName(sid)+': '+pretty(ms)).join('; ') || 'No study time'}`; this.mutate(data => { data.notes[value] = [data.notes[value],text].filter(Boolean).join('\n'); },'Summary added to notes.'); break; }
        case 'delete-session': this.mutate(data => { data.sessions = data.sessions.filter(s => s.id !== value); data.entries = data.entries.filter(e => e.sessionId !== value); },null,'Session deleted'); break;
        case 'new-session': {
          if (C.draftTimes(this.draft).total) { this.toast('Finish the current session first.'); return; }
          const targetSubject = this.data.subjects.some(s => s.id === value && !s.hidden)
            ? value
            : this.data.subjects.find(s => !s.hidden)?.id;
          if (targetSubject) this.chooseSubject(targetSubject);
          this.close('historyModal');
          this.switchTab('timer');
          this.toggleTimer();
          break;
        }
      }
    }
    bind() {
      const on = (id,handler,event = 'click') => $(id).addEventListener(event,handler);
      on('btnStart',() => this.toggleTimer()); on('btnLap',() => this.nextBlock()); on('btnReset',() => this.endSession()); on('activeSubject',event => this.chooseSubject(event.target.value),'change');
      on('quickAddSubject',() => { this.open('settingsModal'); $('subjectName').focus(); }); on('focusToggle',() => this.toggleFocus());
      on('quickRenameSubject',() => this.editSubject(this.draft.activeSubjectId));
      on('settingsToggle',() => this.open('settingsModal')); on('historyToggle',() => this.open('historyModal'));
      on('blocksDetails',() => this.renderBlocks(),'toggle');
      on('tabTimer',() => this.switchTab('timer')); on('tabDiary',() => this.switchTab('diary'));
      on('goalsToggle',() => this.mutate(data => { data.settings.showGoals = !data.settings.showGoals; },null));
      on('timeRangesToggle',() => this.mutate(data => { data.settings.showTimeRanges = !data.settings.showTimeRanges; },null));
      on('prevWeek',() => { if (this.flushNotes()) { this.week.setDate(this.week.getDate()-7); this.renderDiary(); } }); on('nextWeek',() => { if (this.flushNotes()) { this.week.setDate(this.week.getDate()+7); this.renderDiary(); } }); on('todayWeek',() => { if (this.flushNotes()) { this.week = this.weekStart(new Date()); this.renderDiary(); } });
      on('entryForm',event => this.saveEntry(event),'submit'); on('addSubjectForm',event => { event.preventDefault(); this.addSubject($('subjectName').value); $('subjectName').value = ''; },'submit');
      on('renameSubjectForm',event => this.renameSubject(event),'submit');
      for (const key of Object.keys(C.DEFAULTS)) {
        const id = 'setting'+key[0].toUpperCase()+key.slice(1);
        on(id,event => {
          const value = event.target.value, before = this.settings.weekStart;
          if (this.mutate(data => { data.settings[key] = typeof C.DEFAULTS[key] === 'number' ? Number(value) : typeof C.DEFAULTS[key] === 'boolean' ? value === 'true' : value; },null)) {
            if (key === 'weekStart' && before !== value) { this.week = this.weekStart(this.week); this.renderDiary(); }
            if (key === 'dateFormat') { this.invalidateImport(); this.invalidateSync(); }
            if (key === 'chime') { this.draft.lastChime = Number(value) ? Math.floor(C.draftTimes(this.draft).total/(Number(value)*60000)) : 0; this.persistDraft(); }
          } else this.renderSettings();
        },'change');
      }
      on('saveSession',() => this.saveSession()); on('discardSession',() => this.discard()); on('undoButton',() => this.undo());
      on('pasteDiary',() => { $('importYear').value = new Date().getFullYear(); this.invalidateImport(); this.open('importModal'); $('importText').focus(); });
      on('importText',() => this.invalidateImport(),'input'); on('importYear',() => this.invalidateImport(),'input'); on('previewImport',() => this.previewImport()); on('applyImport',() => this.applyImport()); on('applySync',() => this.applySync());
      on('backupButton',() => this.download(`chrono-backup-${C.dateKey()}.json`,JSON.stringify(this.backupObject(),null,2),'application/json'));
      on('restoreButton',() => $('backupFile').click()); on('backupFile',event => { this.readBackup(event.target.files[0]); event.target.value = ''; },'change'); on('confirmRestore',() => this.confirmRestore());
      on('recoveryButton',() => this.download('chrono-previous-snapshot.json',this.storage.getItem('chrono_focus_pre_restore'),'application/json'));
      on('clearHistory',() => this.open('confirmModal'));
      on('confirmDeleteHistory',() => { if (this.mutate(data => { data.entries = data.entries.filter(e => e.source !== 'session'); data.sessions = []; },null)) { this.close('confirmModal'); this.toast('All sessions deleted.'); } });
      on('copyBlocks',() => this.copy(this.blocksText())); on('exportCsv',() => this.download('study-blocks.csv',this.blocksText(true),'text/csv')); on('copyWeek',() => { if (this.flushNotes()) this.copy(this.weekText()); }); on('exportWeek',() => { if (this.flushNotes()) this.download(`study-week-${C.dateKey(this.week)}.md`,this.weekText(),'text/markdown'); });
      on('fullscreenToggle',async () => { try { if (document.fullscreenElement) await document.exitFullscreen(); else await document.documentElement.requestFullscreen(); } catch { this.toast('Fullscreen is unavailable in this browser.'); } });
      document.addEventListener('click',event => { const close = event.target.closest('[data-close]'); if (close) this.close(close.closest('dialog').id); const action = event.target.closest('[data-action]'); if (action) this.handleAction(action.dataset.action,action.dataset.value,action.dataset.date); });
      document.addEventListener('input',event => { if (event.target.dataset.noteDate) this.scheduleNote(event.target.dataset.noteDate,event.target.value); });
      for (const dialog of document.querySelectorAll('dialog')) {
        dialog.addEventListener('cancel',event => { event.preventDefault(); this.close(dialog.id); });
        dialog.addEventListener('click',event => { if (event.target === dialog) { const r = dialog.getBoundingClientRect(); if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) this.close(dialog.id); } });
        dialog.addEventListener('keydown',event => {
          if (event.key !== 'Tab') return;
          const nodes = [...dialog.querySelectorAll('button:not(:disabled), input:not([hidden]), select, textarea, summary')].filter(n => n.getClientRects().length), first = nodes[0], last = nodes[nodes.length-1];
          if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); } else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
        });
      }
      document.querySelector('.tabs').addEventListener('keydown',event => {
        if (!['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
        event.preventDefault(); this.switchTab(event.key === 'Home' ? 'timer' : event.key === 'End' ? 'diary' : this.tab === 'timer' ? 'diary' : 'timer'); $(this.tab === 'timer' ? 'tabTimer' : 'tabDiary').focus();
      });
      window.addEventListener('keydown',event => {
        if (event.repeat || event.ctrlKey || event.metaKey || event.altKey || document.querySelector('dialog[open]') || event.target.closest('input,textarea,select,[contenteditable="true"]')) return;
        if (event.code === 'Space' && event.target.closest('button,summary')) return;
        if (event.code === 'Space') { event.preventDefault(); this.toggleTimer(); }
        else if (event.code === 'KeyL' || event.code === 'KeyB') this.nextBlock(); else if (event.code === 'KeyR') this.endSession(); else if (event.code === 'KeyN') this.switchTab(this.tab === 'timer' ? 'diary' : 'timer'); else if (event.code === 'KeyP') this.open('settingsModal'); else if (event.code === 'KeyM' || event.code === 'KeyH') this.open('historyModal'); else if (event.code === 'KeyF') $('fullscreenToggle').click(); else if (event.code === 'KeyS') this.mutate(data => { data.settings.sound = !data.settings.sound; },null); else if (event.code === 'Digit2' || event.code === 'Digit3') this.mutate(data => { data.settings.precision = Number(event.code.slice(-1)); },null); else if (event.code === 'Escape' && this.focusMode) this.toggleFocus();
      });
    }
  }
  async function probeLocalServer() {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 500) : null;
    try {
      const res = await fetch(`${LOCAL_SERVER_URL}/api/health`, { cache: 'no-store', ...(controller ? { signal: controller.signal } : {}) });
      if (!res.ok) return null;
      return await res.json();
    } catch { return null; }
    finally { if (timer) clearTimeout(timer); }
  }
  async function hydrateFromServer() {
    const res = await fetch('/api/state', { cache: 'no-store' });
    if (res.status === 404) return { remoteSync: false, remoteDataRevision: null };
    const contentType = res.headers?.get?.('content-type') || '';
    if (!contentType.includes('application/json')) {
      if (res.ok) return { remoteSync: false, remoteDataRevision: null };
      throw new Error(`Shared storage returned HTTP ${res.status}.`);
    }
    const remote = await res.json();
    if (!res.ok) throw new Error(remote?.error || `Shared storage returned HTTP ${res.status}.`);
    const serverOs = C.normalizeOs(remote?.os);
    if (remote && remote.data) {
      const validData = C.validate(remote.data);
      const validDraft = remote.draft ? C.validateDraft(remote.draft, validData) : null;
      window.localStorage.setItem(C.KEY, JSON.stringify(validData));
      if (validDraft) window.localStorage.setItem(C.DRAFT_KEY, JSON.stringify(validDraft));
      else window.localStorage.removeItem?.(C.DRAFT_KEY);
      if (remote.preRestore !== undefined && remote.preRestore !== null) {
        window.localStorage.setItem('chrono_focus_pre_restore', typeof remote.preRestore === 'string' ? remote.preRestore : JSON.stringify(remote.preRestore));
      }
      return { remoteSync: true, remoteDataRevision: validData.revision, serverOs };
    }
    return { remoteSync: true, remoteDataRevision: null, serverOs };
  }
  async function boot() {
    try {
      if (isFileMode()) {
        const health = await probeLocalServer();
        if (health?.ok && health.hasData) {
          location.replace(`${LOCAL_SERVER_URL}/`);
          return;
        }
      }
      const options = isHttpMode() ? await hydrateFromServer() : { remoteSync: false, remoteDataRevision: null };
      window.chronoApp = new ChronoStudyApp(options);
    }
    catch (error) {
      $('app').replaceChildren(el('h1','CHRONO FOCUS'),el('p',`Stored data could not be opened: ${error.message}`,'notice'),el('p','Original data has been preserved. Download it for recovery, then reload after resolving storage access or invalid records.','muted'));
      const download = button('Download original data'); download.addEventListener('click',() => {
        const original = {};
        try { for (let i=0;i<localStorage.length;i++) { const key = localStorage.key(i); if (key.startsWith('chrono')) original[key] = localStorage.getItem(key); } } catch { /* Preserve whatever can be read. */ }
        const url = URL.createObjectURL(new Blob([JSON.stringify(original,null,2)],{type:'application/json'})), a = el('a'); a.href=url; a.download='chrono-original-data.json'; a.click(); setTimeout(() => URL.revokeObjectURL(url),1000);
      });
      const reload = button('Reload'); reload.addEventListener('click',() => location.reload()); $('app').append(download,reload);
    }
  }
  window.ChronoStopwatch = ChronoStudyApp;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded',boot); else boot();
})();
