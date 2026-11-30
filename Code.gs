/**
 * SISTEMA DE CONTROLE DE AGENDA, TAREFAS & CRM — MATEUS COZER
 * Backend Google Apps Script (API JSON protegida por PIN)
 *
 * COMO ATUALIZAR NO APPS SCRIPT:
 * 1. Abra a planilha "Controle de Agenda e Demandas" na conta cozermateus@gmail.com.
 * 2. Menu Extensões > Apps Script > substitua todo o conteúdo de Code.gs por este arquivo.
 * 3. Em Configurações do Projeto (engrenagem) > Propriedades do script:
 *    - Adicione a propriedade APP_PIN com o seu PIN pessoal secreto (ex: 6 dígitos).
 *    - (Opcional, Passo 4) Adicione GEMINI_API_KEY e TELEGRAM_BOT_TOKEN.
 * 4. Salve (Ctrl+S) > Implantar > Gerenciar implantações > lápis (Editar) > Nova versão > Implantar.
 */

const CONFIG = {
  // Segurança: defina APP_PIN em "Propriedades do script" no Apps Script.
  // Não coloque seu PIN real no GitHub público.
  DEFAULT_PIN: 'DEFINIR_APP_PIN_NAS_PROPRIEDADES',
  TIMEZONE: 'America/Sao_Paulo',
  SHEET_DEMANDAS: 'Demandas',
  SHEET_CRM: 'CRM',
  SHEET_AUDITORIA: 'Auditoria',
  FOLLOWUP_DAYS: 2,

  // Agendas configuradas em cozermateus@gmail.com (todas as 5 frentes + Feriados)
  CALENDARS: [
    { front: 'Particular', name: 'Pessoal Mateus',              id: 'cozermateus@gmail.com' },
    { front: 'Otimize',    name: 'Otimize',                     id: '396082c2658d0ab8b2222adb27c39903b0619fb2f46fbdb6bbf6e8a4888bf606@group.calendar.google.com' },
    { front: 'SR',         name: 'SR Contabilidade',            id: '9407475f47d378d4f5ddb0162605a33bc6fd268839a74892cfa6cee951ac3728@group.calendar.google.com' },
    { front: 'Sette',      name: 'Consultoria Sette',           id: '98ed2efcf8bb4728b1236a8bd2b28c82408622c34554000f069a278884ca6ef7@group.calendar.google.com' },
    { front: 'Reforma',    name: 'Consultoria Reforma (Tiago)', id: '350f6333e12bd285ff4768fac1ef32b24e2b70228975134174f75ca5a05bc704@group.calendar.google.com' },
    { front: 'Otimize',    name: 'Reunião Cliente',             id: '59213d80d5690a0b74e29e018aeeacbb197128f00d378423d92d662f6fcf5489@group.calendar.google.com' },
    { front: 'Otimize',    name: 'Otimize Workspace',           id: 'contato@otimizenow.com.br' },
    { front: 'Feriado',    name: 'Feriados Brasil',             id: 'pt.brazilian#holiday@group.v.calendar.google.com', readonly: true }
  ]
};

function doGet(e) {
  try {
    const p = (e && e.parameter) || {};
    if (!p.pin) {
      return json_({ ok: true, status: 'API Central Mateus online. Informe o PIN.' });
    }
    if (!validarPin_(p.pin)) return json_({ ok: false, error: 'PIN inválido.' });
    return json_({
      ok: true,
      cards: listarDemandas_(),
      leads: listarLeads_(),
      events: listarEventosPeriodo_(),
      audit: listarAuditoria_(50),
      updatedAt: fmtDateTime_(new Date())
    });
  } catch (err) {
    return json_({ ok: false, error: err.message });
  }
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');

    // Rota dedicada para Webhook do Bot Pessoal no Telegram (sem usar PIN na URL)
    if (body && (body.update_id != null || body.message || body.edited_message)) {
      lock.waitLock(10000);
      tratarWebhookTelegram_(body);
      return json_({ ok: true });
    }

    if (!validarPin_(body.pin)) return json_({ ok: false, error: 'PIN inválido ou APP_PIN não configurado nas Propriedades do script.' });
    const a = body.action || 'quick_add';
    if (a === 'sync') {
      return json_({
        ok: true,
        cards: listarDemandas_(),
        leads: listarLeads_(),
        events: listarEventosPeriodo_(),
        audit: listarAuditoria_(50),
        updatedAt: fmtDateTime_(new Date())
      });
    }
    lock.waitLock(10000);
    let res;
    switch (a) {
      case 'quick_add':    res = capturaRapida_(body.text || '', body.origem || 'Web'); break;
      case 'add_task':     res = criarDemanda_(body.item || {}, body.origem || 'Web'); break;
      case 'update_task':  res = atualizarDemanda_(body.item || {}, body.origem || 'Web'); break;
      case 'cobrei_task':  res = cobreiDemanda_(body.id, body.origem || 'Web'); break;
      case 'delete_task':  res = excluirLinha_(CONFIG.SHEET_DEMANDAS, body.id, 'EXCLUIDO', body.origem || 'Web'); break;
      case 'add_lead':     res = criarLead_(body.item || {}, body.origem || 'Web'); break;
      case 'update_lead':  res = atualizarLead_(body.item || {}, body.origem || 'Web'); break;
      case 'cobrei_lead':  res = cobreiLead_(body.id, body.origem || 'Web'); break;
      case 'delete_lead':  res = excluirLinha_(CONFIG.SHEET_CRM, body.id, 'CRM EXCLUIDO', body.origem || 'Web'); break;
      case 'add_event':    res = criarEventoAgenda_(body.event || {}, body.origem || 'Web'); break;
      case 'move_event':   res = moverEventoAgenda_(body.event || {}, body.origem || 'Web'); break;
      case 'delete_event': res = excluirEventoAgenda_(body.event || {}, body.origem || 'Web'); break;
      default: return json_({ ok: false, error: 'Ação desconhecida: ' + a });
    }
    return json_({ ok: true, data: res });
  } catch (err) {
    return json_({ ok: false, error: err.message });
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

// ===================== HELPERS =====================

function validarPin_(pin) {
  const expected = String(PropertiesService.getScriptProperties().getProperty('APP_PIN') || '').trim();
  if (!expected || expected === CONFIG.DEFAULT_PIN) return false;
  return String(pin || '').trim() === expected;
}

function safeCell_(val) {
  const s = String(val == null ? '' : val).trim();
  if (/^[=+\-@]/.test(s) && !/^-\d+(\.\d+)?$/.test(s)) return "'" + s;
  return s;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function sheet_(name) {
  const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(name);
  if (!sh) throw new Error('Aba não encontrada: ' + name);
  return sh;
}

function fmtDate_(d) { return Utilities.formatDate(d, CONFIG.TIMEZONE, 'yyyy-MM-dd'); }
function fmtDateTime_(d) { return Utilities.formatDate(d, CONFIG.TIMEZONE, 'yyyy-MM-dd HH:mm'); }

/**
 * Soma N dias úteis corretamente (pula sábados e domingos passo a passo).
 * Ex.: Sexta + 2 dias úteis = Terça (não Segunda).
 */
function addDiasUteis_(baseIso, dias) {
  const hoje = fmtDate_(new Date());
  const start = (baseIso && baseIso > hoje) ? baseIso : hoje;
  const parts = start.split('-').map(Number);
  const dt = new Date(parts[0], parts[1] - 1, parts[2], 12, 0, 0);
  let added = 0;
  const target = Math.max(1, Number(dias) || 1);
  while (added < target) {
    dt.setDate(dt.getDate() + 1);
    const dow = dt.getDay();
    if (dow !== 0 && dow !== 6) added++;
  }
  return fmtDate_(dt);
}

function parseJsonSafe_(s) {
  try { return JSON.parse(s || '[]'); } catch (_) { return []; }
}

function nextId_(sh, prefix) {
  const last = sh.getLastRow();
  let max = 0;
  if (last > 1) {
    sh.getRange(2, 1, last - 1, 1).getValues().forEach(r => {
      const m = String(r[0] || '').match(new RegExp(prefix + '-(\\d+)', 'i'));
      if (m) max = Math.max(max, parseInt(m[1], 10));
    });
  }
  return prefix + '-' + String(max + 1).padStart(3, '0');
}

function findRow_(sh, id) {
  const last = sh.getLastRow();
  if (last <= 1) return -1;
  const ids = sh.getRange(2, 1, last - 1, 1).getValues();
  for (let i = 0; i < ids.length; i++) {
    if (String(ids[i][0]).trim() === String(id).trim()) return i + 2;
  }
  return -1;
}

function log_(acao, idItem, titulo, frente, detalhes, origem) {
  sheet_(CONFIG.SHEET_AUDITORIA).appendRow([
    fmtDateTime_(new Date()), acao, idItem, titulo, frente, detalhes, origem || 'Web'
  ]);
}

function listarAuditoria_(limit) {
  const vals = sheet_(CONFIG.SHEET_AUDITORIA).getDataRange().getValues();
  if (vals.length <= 1) return [];
  return vals.slice(1).reverse().slice(0, limit || 50).map(r => ({
    at: r[0] instanceof Date ? fmtDateTime_(r[0]) : String(r[0] || ''),
    action: String(r[1] || ''),
    detail: `${r[2]} · ${r[3]} (${r[5]})`
  }));
}

// ===================== DEMANDAS (TAREFAS) =====================

function garantirColunasExtras_(sh) {
  if (sh.getLastColumn() < 16 || !sh.getRange(1, 16).getValue()) sh.getRange(1, 16).setValue('Responsavel');
  if (sh.getLastColumn() < 17 || !sh.getRange(1, 17).getValue()) sh.getRange(1, 17).setValue('Checklist_JSON');
  if (sh.getLastColumn() < 18 || !sh.getRange(1, 18).getValue()) sh.getRange(1, 18).setValue('Processo_Modelo');
}

function listarDemandas_() {
  const sh = sheet_(CONFIG.SHEET_DEMANDAS);
  const vals = sh.getDataRange().getValues();
  if (vals.length <= 1) return [];
  const out = [];
  for (let i = 1; i < vals.length; i++) {
    const r = vals[i];
    if (!r[0] && !r[2]) continue;
    const status = String(r[7] || 'Pendente');
    let stage = String(r[13] || '').trim();
    if (!stage) stage = status === 'Concluído' ? 'done' : (String(r[4]) === 'Follow-up' ? 'waiting' : 'todo');
    const prioRaw = String(r[5] || '2');
    const prioNum = prioRaw.charAt(0).match(/[1-4]/) ? prioRaw.charAt(0) : '2';
    out.push({
      id: String(r[0]),
      createdAt: r[1] instanceof Date ? fmtDate_(r[1]) : String(r[1] || '').slice(0, 10),
      title: String(r[2] || ''),
      front: normalizarFrente_(r[3]),
      type: String(r[4] || 'Tarefa'),
      priority: prioNum,
      due: r[6] instanceof Date ? fmtDate_(r[6]) : String(r[6] || ''),
      stage: stage,
      cobrancas: Number(r[8] || 0),
      lastCharge: r[9] instanceof Date ? fmtDateTime_(r[9]) : String(r[9] || ''),
      contact: String(r[10] || ''),
      notes: String(r[12] || ''),
      assignee: String(r[15] || 'Comigo').trim() || 'Comigo',
      comments: parseJsonSafe_(r[14]),
      checklist: parseJsonSafe_(r[16]),
      processModel: String(r[17] || '').trim()
    });
  }
  return out;
}

function normalizarFrente_(f) {
  const s = String(f || '');
  if (s.indexOf('Sette') >= 0) return 'Sette';
  if (s.indexOf('Reforma') >= 0 || s.indexOf('Tiago') >= 0) return 'Reforma';
  if (s.indexOf('Otimize') >= 0) return 'Otimize';
  if (s === 'SR' || s.indexOf('SR ') >= 0 || s.indexOf('| SR') >= 0) return 'SR';
  return 'Particular';
}

function detectarFrenteEvento_(calFront, title) {
  if (calFront && calFront !== 'Particular') return calFront;
  const s = String(title || '');
  if (/\|\s*sr\b|\bsr\s+contab/i.test(s)) return 'SR';
  if (/\|\s*otimize\b|\botimize\b/i.test(s)) return 'Otimize';
  if (/\|\s*sette\b|\bsette\b/i.test(s)) return 'Sette';
  if (/\|\s*reforma\b|\breforma\b/i.test(s)) return 'Reforma';
  return calFront || 'Particular';
}

function prioLabel_(n) {
  const map = { '1': '1 - Prazo legal/multa', '2': '2 - Cliente/receita', '3': '3 - Crescimento', '4': '4 - Resto' };
  return map[String(n)] || '2 - Cliente/receita';
}

function criarDemanda_(item, origem) {
  const sh = sheet_(CONFIG.SHEET_DEMANDAS);
  garantirColunasExtras_(sh);
  const id = nextId_(sh, 'DEM');
  const assignee = String(item.assignee || 'Comigo').trim() || 'Comigo';
  const checklist = Array.isArray(item.checklist) ? item.checklist : [];
  const processModel = String(item.processModel || '').trim();
  const stage = item.stage || (item.type === 'Processo' || item.type === 'Follow-up' || assignee !== 'Comigo' ? 'waiting' : 'inbox');
  const status = stage === 'done' ? 'Concluído' : 'Pendente';
  const comments = item.comments || [];
  sh.appendRow([
    id, fmtDateTime_(new Date()), safeCell_(item.title),
    item.front || 'Otimize', item.type || 'Tarefa', prioLabel_(item.priority),
    item.due || fmtDate_(new Date()), status, Number(item.cobrancas || 0), '',
    safeCell_(item.contact), origem, safeCell_(item.notes), stage,
    JSON.stringify(comments), safeCell_(assignee),
    JSON.stringify(checklist), safeCell_(processModel)
  ]);
  log_('CRIADO', id, item.title, item.front, `Tipo: ${item.type || 'Tarefa'} | Resp: ${assignee} | Venc: ${item.due}`, origem);
  return { id };
}

function atualizarDemanda_(item, origem) {
  const sh = sheet_(CONFIG.SHEET_DEMANDAS);
  garantirColunasExtras_(sh);
  const row = findRow_(sh, item.id);
  if (row < 0) throw new Error('Demanda não encontrada: ' + item.id);
  const status = item.stage === 'done' ? 'Concluído' : 'Pendente';
  const checklist = Array.isArray(item.checklist) ? item.checklist : [];
  const processModel = String(item.processModel || '').trim();
  sh.getRange(row, 3, 1, 6).setValues([[
    safeCell_(item.title), item.front, item.type || 'Tarefa', prioLabel_(item.priority), item.due, status
  ]]);
  sh.getRange(row, 11).setValue(safeCell_(item.contact));
  sh.getRange(row, 13).setValue(safeCell_(item.notes));
  sh.getRange(row, 14, 1, 5).setValues([[
    item.stage,
    JSON.stringify(item.comments || []),
    safeCell_(item.assignee || 'Comigo') || 'Comigo',
    JSON.stringify(checklist),
    safeCell_(processModel)
  ]]);
  log_('EDITADO', item.id, item.title, item.front, `Etapa: ${item.stage} | Resp: ${item.assignee || 'Comigo'} | Venc: ${item.due}`, origem);
  return { id: item.id };
}

function cobreiDemanda_(id, origem) {
  const sh = sheet_(CONFIG.SHEET_DEMANDAS);
  garantirColunasExtras_(sh);
  const row = findRow_(sh, id);
  if (row < 0) throw new Error('Demanda não encontrada: ' + id);
  const vals = sh.getRange(row, 1, 1, 16).getValues()[0];
  const qtd = Number(vals[8] || 0) + 1;
  const dueAtual = vals[6] instanceof Date ? fmtDate_(vals[6]) : String(vals[6] || '');
  const novoVenc = addDiasUteis_(dueAtual, CONFIG.FOLLOWUP_DAYS);
  const comments = parseJsonSafe_(vals[14]);
  comments.push({ at: fmtDateTime_(new Date()), text: `Cobrança #${qtd} registrada. Próxima em ${novoVenc}.` });
  sh.getRange(row, 7).setValue(novoVenc);
  sh.getRange(row, 9).setValue(qtd);
  sh.getRange(row, 10).setValue(fmtDateTime_(new Date()));
  sh.getRange(row, 14).setValue('waiting');
  sh.getRange(row, 15).setValue(JSON.stringify(comments));
  log_('COBREI', id, vals[2], vals[3], `Cobrança #${qtd} → ${novoVenc}`, origem);
  return { id, cobrancas: qtd, due: novoVenc };
}

// ===================== CRM (LEADS) =====================

function listarLeads_() {
  const vals = sheet_(CONFIG.SHEET_CRM).getDataRange().getValues();
  if (vals.length <= 1) return [];
  const out = [];
  for (let i = 1; i < vals.length; i++) {
    const r = vals[i];
    if (!r[0] && !r[2]) continue;
    out.push({
      id: String(r[0]),
      createdAt: r[1] instanceof Date ? fmtDate_(r[1]) : String(r[1] || '').slice(0, 10),
      name: String(r[2] || ''),
      contact: String(r[3] || ''),
      origin: String(r[4] || 'Indicação'),
      front: normalizarFrente_(r[5]),
      temp: String(r[6] || 'Morno'),
      stage: String(r[7] || 'novo'),
      value: Number(r[8] || 0),
      unit: String(r[9] || '/mês'),
      nextDate: r[10] instanceof Date ? fmtDate_(r[10]) : String(r[10] || ''),
      nextStep: String(r[11] || ''),
      cobrancas: Number(r[12] || 0),
      comments: parseJsonSafe_(r[13])
    });
  }
  return out;
}

function criarLead_(item, origem) {
  const sh = sheet_(CONFIG.SHEET_CRM);
  const id = nextId_(sh, 'CRM');
  const comments = item.comments || [];
  sh.appendRow([
    id, fmtDateTime_(new Date()), safeCell_(item.name),
    safeCell_(item.contact), item.origin || 'Indicação', item.front || 'Otimize',
    item.temp || 'Morno', item.stage || 'novo', Number(item.value || 0),
    item.unit || '/mês', item.nextDate || fmtDate_(new Date()),
    safeCell_(item.nextStep), Number(item.cobrancas || 0), JSON.stringify(comments)
  ]);
  log_('CRM CRIADO', id, item.name, item.front, `${item.origin} | ${item.temp} | ${item.stage}`, origem);
  return { id };
}

function atualizarLead_(item, origem) {
  const sh = sheet_(CONFIG.SHEET_CRM);
  const row = findRow_(sh, item.id);
  if (row < 0) throw new Error('Lead não encontrado: ' + item.id);
  sh.getRange(row, 3, 1, 12).setValues([[
    safeCell_(item.name), safeCell_(item.contact), item.origin || 'Indicação', item.front || 'Otimize',
    item.temp || 'Morno', item.stage || 'novo', Number(item.value || 0),
    item.unit || '/mês', item.nextDate || '', safeCell_(item.nextStep),
    Number(item.cobrancas || 0), JSON.stringify(item.comments || [])
  ]]);
  log_('CRM EDITADO', item.id, item.name, item.front, `Etapa: ${item.stage} | Temp: ${item.temp}`, origem);
  return { id: item.id };
}

function cobreiLead_(id, origem) {
  const sh = sheet_(CONFIG.SHEET_CRM);
  const row = findRow_(sh, id);
  if (row < 0) throw new Error('Lead não encontrado: ' + id);
  const vals = sh.getRange(row, 1, 1, 14).getValues()[0];
  const qtd = Number(vals[12] || 0) + 1;
  const atual = vals[10] instanceof Date ? fmtDate_(vals[10]) : String(vals[10] || '');
  const novo = addDiasUteis_(atual, CONFIG.FOLLOWUP_DAYS);
  const comments = parseJsonSafe_(vals[13]);
  comments.push({ at: fmtDateTime_(new Date()), text: `Follow-up comercial #${qtd}. Próximo em ${novo}.` });
  sh.getRange(row, 11).setValue(novo);
  sh.getRange(row, 13).setValue(qtd);
  sh.getRange(row, 14).setValue(JSON.stringify(comments));
  log_('CRM COBREI', id, vals[2], vals[5], `Follow-up #${qtd} → ${novo}`, origem);
  return { id, cobrancas: qtd, nextDate: novo };
}

function excluirLinha_(sheetName, id, acao, origem) {
  const sh = sheet_(sheetName);
  const row = findRow_(sh, id);
  if (row < 0) throw new Error('Item não encontrado: ' + id);
  const vals = sh.getRange(row, 1, 1, 6).getValues()[0];
  log_(acao, id, vals[2], vals[3] || vals[5], 'Removido pelo usuário', origem);
  sh.deleteRow(row);
  return { id, deleted: true };
}

// ===================== GOOGLE AGENDA (4 SEMANAS: -7 a +21 DIAS) =====================

function listarEventosPeriodo_() {
  const hoje = new Date();
  const ini = new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate() - 7, 0, 0, 0);
  const fim = new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate() + 21, 23, 59, 59);

  const out = [];
  CONFIG.CALENDARS.forEach(c => {
    if (!c.id || c.id.indexOf('ID_') === 0) return;
    try {
      const cal = CalendarApp.getCalendarById(c.id);
      if (!cal) return;
      cal.getEvents(ini, fim).forEach(ev => {
        const isAllDay = ev.isAllDayEvent();
        const start = ev.getStartTime();
        const end = ev.getEndTime();
        const startMin = isAllDay ? 0 : (start.getHours() * 60 + start.getMinutes());
        let endMin = isAllDay ? 1440 : (end.getHours() * 60 + end.getMinutes());
        if (!isAllDay && endMin <= startMin) endMin = startMin + 60;
        out.push({
          id: ev.getId(),
          calendarId: c.id,
          calendarName: c.name,
          readonly: Boolean(c.readonly),
          date: fmtDate_(start),
          hour: start.getHours(),
          startMin: startMin,
          endMin: endMin,
          allDay: isAllDay,
          title: ev.getTitle(),
          description: ev.getDescription() || '',
          location: ev.getLocation() || '',
          front: detectarFrenteEvento_(c.front, ev.getTitle())
        });
      });
    } catch (_) {}
  });
  return out;
}

function criarEventoAgenda_(ev, origem) {
  const calCfg = CONFIG.CALENDARS.find(c => !c.readonly && c.front === ev.front) || CONFIG.CALENDARS[0];
  const cal = CalendarApp.getCalendarById(calCfg.id);
  if (!cal) throw new Error('Agenda não encontrada para frente: ' + ev.front);
  const p = String(ev.date).split('-').map(Number);
  const startMin = ev.startMin != null ? Number(ev.startMin) : (Number(ev.hour || 9) * 60);
  const durationMin = Math.max(15, Number(ev.durationMin || 60));
  const ini = new Date(p[0], p[1] - 1, p[2], Math.floor(startMin / 60), startMin % 60, 0);
  const fim = new Date(ini.getTime() + durationMin * 60 * 1000);
  const created = cal.createEvent(String(ev.title || 'Reunião'), ini, fim, {
    description: String(ev.description || '')
  });
  log_('AGENDADO', 'CAL', ev.title, ev.front, `${ev.date} ${Math.floor(startMin / 60)}:${String(startMin % 60).padStart(2, '0')} (${durationMin}min)`, origem);
  return { ok: true, id: created.getId() };
}

function validarAgendaGravavel_(calendarId) {
  const cfg = CONFIG.CALENDARS.find(c => c.id === calendarId);
  if (!cfg || cfg.readonly) throw new Error('Agenda não autorizada para alteração.');
  return cfg;
}

function moverEventoAgenda_(ev, origem) {
  if (!ev.id || !ev.calendarId || !ev.date) throw new Error('Dados do evento incompletos para remarcar.');
  validarAgendaGravavel_(ev.calendarId);
  const cal = CalendarApp.getCalendarById(ev.calendarId);
  if (!cal) throw new Error('Agenda não encontrada.');
  const target = cal.getEventById(ev.id);
  if (!target) throw new Error('Compromisso não encontrado na agenda.');
  const origDurMs = Math.max(15 * 60 * 1000, target.getEndTime().getTime() - target.getStartTime().getTime());
  const durMs = ev.durationMin ? Math.max(15, Number(ev.durationMin)) * 60 * 1000 : origDurMs;
  const p = String(ev.date).split('-').map(Number);
  const startMin = ev.startMin != null ? Number(ev.startMin) : (Number(ev.hour || 9) * 60);
  const ini = new Date(p[0], p[1] - 1, p[2], Math.floor(startMin / 60), startMin % 60, 0);
  const fim = new Date(ini.getTime() + durMs);
  target.setTime(ini, fim);
  log_('AGENDA REMARCADO', 'CAL', target.getTitle(), ev.front || 'Particular', `${ev.date} às ${Math.floor(startMin / 60)}:${String(startMin % 60).padStart(2, '0')}`, origem);
  return { ok: true, id: ev.id, date: ev.date, startMin };
}

function excluirEventoAgenda_(ev, origem) {
  if (!ev.id || !ev.calendarId) throw new Error('Dados do evento incompletos para exclusão.');
  validarAgendaGravavel_(ev.calendarId);
  const cal = CalendarApp.getCalendarById(ev.calendarId);
  if (!cal) throw new Error('Agenda não encontrada.');
  const target = cal.getEventById(ev.id);
  if (!target) throw new Error('Compromisso não encontrado na agenda.');
  const title = target.getTitle();
  target.deleteEvent();
  log_('AGENDA EXCLUIDO', 'CAL', title, ev.front || 'Particular', `${ev.date || ''}`, origem);
  return { ok: true, deleted: true };
}

// ===================== CAPTURA RÁPIDA (WEB / IPHONE / VOZ) =====================

function detectarDataTexto_(low) {
  const hoje = new Date();
  if (/\bamanh[aã]\b/.test(low)) {
    hoje.setDate(hoje.getDate() + 1);
    return fmtDate_(hoje);
  }
  const diasMap = [
    { re: /\bdomingo\b/, dow: 0 },
    { re: /\bsegunda\b/, dow: 1 },
    { re: /\bter[cç]a\b/, dow: 2 },
    { re: /\bquarta\b/, dow: 3 },
    { re: /\bquinta\b/, dow: 4 },
    { re: /\bsexta\b/, dow: 5 },
    { re: /\bs[aá]bado\b/, dow: 6 }
  ];
  for (let i = 0; i < diasMap.length; i++) {
    if (diasMap[i].re.test(low)) {
      let diff = (diasMap[i].dow - hoje.getDay() + 7) % 7;
      if (diff === 0) diff = 7;
      hoje.setDate(hoje.getDate() + diff);
      return fmtDate_(hoje);
    }
  }
  return fmtDate_(hoje);
}

function detectarResponsavelTexto_(low) {
  const equipe = [
    { re: /\bkaren\b/, name: 'Karen' },
    { re: /\bnicolas\b/, name: 'Nicolas' },
    { re: /\btiago\b/, name: 'Tiago' },
    { re: /\belizandra\b/, name: 'Elizandra' },
    { re: /\bkalleo\b/, name: 'Kalleo' },
    { re: /\banilton\b/, name: 'Anilton' },
    { re: /\bgraciele\b/, name: 'Graciele' },
    { re: /\bcliente\b/, name: 'Cliente' }
  ];
  for (let i = 0; i < equipe.length; i++) {
    if (equipe[i].re.test(low)) return equipe[i].name;
  }
  return 'Comigo';
}

function capturaRapida_(texto, origem) {
  const low = texto.toLowerCase();
  let front = 'Otimize';
  if (/\b(sr|karen|elizandra|kalleo|anilton|graciele|societ|fiscal|dp|rafael)\b/.test(low)) front = 'SR';
  else if (/\b(sette|exterior|cripto|sa[ií]da)\b/.test(low)) front = 'Sette';
  else if (/\b(tiago|reforma)\b/.test(low)) front = 'Reforma';
  else if (/\b(pessoal|particular|m[eé]dico|casa|fam[ií]lia|cabelo)\b/.test(low)) front = 'Particular';

  const due = detectarDataTexto_(low);

  // Se mencionar hora explícita + reunião/marcar/agendar (ex: "marcar reunião Rafael SR hoje 11h")
  const horaMatch = low.match(/\b([01]?\d|2[0-3])\s*(?:h|:(\d{2}))\b/);
  if (horaMatch && /\b(reuni[aã]o|marcar|agendar|alinhamento|call)\b/.test(low)) {
    const hh = parseInt(horaMatch[1], 10);
    const mm = horaMatch[2] ? parseInt(horaMatch[2], 10) : 0;
    return criarEventoAgenda_({
      date: due,
      startMin: hh * 60 + mm,
      durationMin: 60,
      title: texto.charAt(0).toUpperCase() + texto.slice(1),
      front
    }, origem);
  }

  if (/\b(lead|proposta|or[cç]amento|prospect)\b/.test(low)) {
    return criarLead_({
      name: texto.replace(/\b(lead|novo lead)\b/i, '').trim() || texto,
      contact: origem,
      origin: /\bindica[cç][aã]o\b/.test(low) ? 'Indicação' : (/\binsta\b/.test(low) ? 'Instagram' : 'WhatsApp'),
      front: front === 'Particular' ? 'Otimize' : front,
      temp: /\bquente\b/.test(low) ? 'Quente' : (/\bfrio\b/.test(low) ? 'Frio' : 'Morno'),
      stage: /\bproposta\b/.test(low) ? 'proposta' : 'novo',
      value: 0, unit: '/mês', nextDate: due, nextStep: 'Qualificar lead'
    }, origem);
  }

  let type = 'Tarefa';
  if (/\b(cobrar|follow|retorno)\b/.test(low)) type = 'Follow-up';
  else if (/\b(reuni[aã]o|marcar|agendar)\b/.test(low)) type = 'Marcar reunião';
  else if (/\b(prazo|entregar|darf|das|guia|multa)\b/.test(low)) type = 'Entrega/prazo';

  const assignee = detectarResponsavelTexto_(low);

  return criarDemanda_({
    title: texto.charAt(0).toUpperCase() + texto.slice(1),
    front, type, assignee,
    priority: /\b(multa|urgente|hoje|prazo)\b/.test(low) ? '1' : '2',
    due,
    stage: (type === 'Follow-up' || assignee !== 'Comigo') ? 'waiting' : 'inbox'
  }, origem);
}

// ===================== ASSISTENTE PESSOAL TELEGRAM + GEMINI (CUSTO R$ 0) =====================

const PROCESS_TEMPLATES_GS = {
  Abertura: [
    'Documentos enviados / recebidos',
    'Viabilidade e Contrato Social',
    'Protocolo Junta / CNPJ / IE / Alvará',
    'Certificado Digital e Regime Tributário',
    'Cadastro completo no sistema contábil',
    'Boas-vindas e 1º fechamento conferido'
  ],
  Onboarding: [
    'Contrato assinado e procuração e-CAC',
    'Docs e balancete do contador anterior',
    'Cadastro da empresa e equipe no sistema',
    'Reunião de alinhamento com o cliente',
    '1º mês conferido e rodando liso'
  ],
  'Alteração': [
    'Documentos e definições recebidos',
    'Minuta aprovada e assinada',
    'Protocolo Junta Comercial',
    'Atualização RFB / Prefeitura / Órgãos',
    'Atualizado no sistema e confirmado com cliente'
  ],
  Consultoria: [
    'Levantamento de documentos e dados',
    'Diagnóstico, estudo e cálculos',
    'Reunião de apresentação / entrega',
    'Protocolos e execução das ações',
    'Acompanhamento final e encerrado'
  ]
};

/**
 * Execute esta função 1 única vez no editor do Apps Script depois de cadastrar
 * TELEGRAM_BOT_TOKEN nas Propriedades do script. Registra o Webhook e o menu de comandos.
 */
function configurarWebhookTelegram() {
  const props = PropertiesService.getScriptProperties();
  const token = String(props.getProperty('TELEGRAM_BOT_TOKEN') || '').trim();
  const webAppUrl = ScriptApp.getService().getUrl();
  if (!token) throw new Error('Cadastre TELEGRAM_BOT_TOKEN nas Propriedades do script primeiro.');
  if (!webAppUrl) throw new Error('Implante o Apps Script como App da Web primeiro.');
  const resp = UrlFetchApp.fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({ url: webAppUrl }),
    muteHttpExceptions: true
  });
  UrlFetchApp.fetch(`https://api.telegram.org/bot${token}/setMyCommands`, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({
      commands: [
        { command: 'hoje',      description: 'Agenda de hoje + Top 3 + resumo' },
        { command: 'cobrar',    description: 'Tudo que vence hoje ou está atrasado' },
        { command: 'processos', description: 'Radar de aberturas, alterações e consultorias' },
        { command: 'equipe',    description: 'Pendências por pessoa (ex: /equipe Karen)' },
        { command: 'ajuda',     description: 'Ver como usar o assistente' }
      ]
    }),
    muteHttpExceptions: true
  });
  Logger.log(resp.getContentText());
  return resp.getContentText();
}

function enviarMensagemTelegram_(chatId, texto) {
  const token = String(PropertiesService.getScriptProperties().getProperty('TELEGRAM_BOT_TOKEN') || '').trim();
  if (!token || !chatId) return;
  const maxLen = 3900;
  const body = String(texto || '').slice(0, maxLen);
  UrlFetchApp.fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({ chat_id: chatId, text: body }),
    muteHttpExceptions: true
  });
}

function fmtDateBRGs_(iso) {
  const p = String(iso || '').split('-');
  return p.length === 3 ? `${p[2]}/${p[1]}` : String(iso || '—');
}

function fmtMinGs_(m) {
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

function resumoHojeTelegram_() {
  const hoje = fmtDate_(new Date());
  const eventos = listarEventosPeriodo_()
    .filter(e => e.date === hoje && !e.allDay)
    .sort((a, b) => a.startMin - b.startMin);
  const demandas = listarDemandas_();
  const leads = listarLeads_();

  const linhas = [`📅 RESUMO DE HOJE (${fmtDateBRGs_(hoje)})`, ''];

  linhas.push('🕒 AGENDA:');
  if (eventos.length) {
    eventos.forEach(ev => linhas.push(`• ${fmtMinGs_(ev.startMin)}–${fmtMinGs_(ev.endMin)} · ${ev.title} (${ev.front})`));
  } else {
    linhas.push('• Agenda livre hoje!');
  }

  const minhas = demandas
    .filter(c => c.stage !== 'done' && c.stage !== 'waiting' && c.type !== 'Processo' && (!c.assignee || c.assignee === 'Comigo'))
    .sort((a, b) => String(a.due || '9999').localeCompare(String(b.due || '9999')) || String(a.priority).localeCompare(String(b.priority)))
    .slice(0, 3);

  linhas.push('', '⚡ TOP 3 NA SUA MÃO:');
  if (minhas.length) {
    minhas.forEach((c, i) => linhas.push(`${i + 1}. [${c.front}] ${c.title} (${fmtDateBRGs_(c.due)})`));
  } else {
    linhas.push('• Nenhuma execução solta pendente!');
  }

  const cobrarDem = demandas.filter(c => c.stage !== 'done' && (c.due && c.due <= hoje) && (c.type === 'Processo' || c.type === 'Follow-up' || c.stage === 'waiting' || (c.assignee && c.assignee !== 'Comigo'))).length;
  const cobrarCrm = leads.filter(l => l.stage !== 'fechado' && l.stage !== 'perdido' && l.nextDate && l.nextDate <= hoje).length;
  const procsAtivos = demandas.filter(c => c.stage !== 'done' && (c.type === 'Processo' || (c.checklist && c.checklist.length))).length;

  linhas.push('', `🔔 Cobranças vencidas/hoje: ${cobrarDem + cobrarCrm} (use /cobrar)`);
  linhas.push(`📋 Processos ativos: ${procsAtivos} (use /processos)`);
  return linhas.join('\n');
}

function resumoCobrarTelegram_() {
  const hoje = fmtDate_(new Date());
  const demandas = listarDemandas_()
    .filter(c => c.stage !== 'done' && (!c.due || c.due <= hoje) && (c.type === 'Processo' || c.type === 'Follow-up' || c.stage === 'waiting' || (c.assignee && c.assignee !== 'Comigo')))
    .sort((a, b) => String(a.due).localeCompare(String(b.due)));
  const leads = listarLeads_()
    .filter(l => l.stage !== 'fechado' && l.stage !== 'perdido' && (!l.nextDate || l.nextDate <= hoje))
    .sort((a, b) => String(a.nextDate).localeCompare(String(b.nextDate)));

  if (!demandas.length && !leads.length) return '✅ Fila de cobrança zerada hoje!';

  const linhas = [`🔔 PARA COBRAR HOJE (${demandas.length + leads.length})`, ''];
  demandas.forEach(c => {
    const resp = c.assignee && c.assignee !== 'Comigo' ? `👤 ${c.assignee}` : 'Operacional';
    const prox = (c.checklist || []).find(s => !s.done);
    const extra = prox ? ` · Próx: ${prox.text}` : '';
    linhas.push(`• [${c.front}] ${c.title}\n   ${resp} · Venc ${fmtDateBRGs_(c.due)}${extra}`);
  });
  leads.forEach(l => {
    linhas.push(`• [CRM · ${l.front}] ${l.name} (${l.temp})\n   Retorno ${fmtDateBRGs_(l.nextDate)}${l.nextStep ? ' · ' + l.nextStep : ''}`);
  });
  return linhas.join('\n');
}

function resumoProcessosTelegram_() {
  const procs = listarDemandas_()
    .filter(c => c.stage !== 'done' && (c.type === 'Processo' || (c.checklist && c.checklist.length)))
    .sort((a, b) => String(a.due || '9999').localeCompare(String(b.due || '9999')));
  if (!procs.length) return '📋 Nenhum processo em andamento no momento.';
  const linhas = [`📋 PROCESSOS EM ANDAMENTO (${procs.length})`, ''];
  procs.forEach(c => {
    const list = c.checklist || [];
    const doneN = list.filter(s => s.done).length;
    const prox = list.find(s => !s.done);
    linhas.push(`• [${c.front}] ${c.title} (${c.processModel || 'Processo'} · ${doneN}/${list.length})`);
    linhas.push(`   👤 ${c.assignee || 'Comigo'} · Checar ${fmtDateBRGs_(c.due)}${prox ? '\n   ▶ ' + prox.text : ''}`);
  });
  return linhas.join('\n');
}

function resumoEquipeTelegram_(nomeFiltro) {
  const alvo = String(nomeFiltro || '').trim().toLowerCase();
  const abertas = listarDemandas_().filter(c => c.stage !== 'done');
  if (!alvo) {
    const contagem = {};
    abertas.forEach(c => {
      const r = c.assignee || 'Comigo';
      contagem[r] = (contagem[r] || 0) + 1;
    });
    const linhas = ['👥 PENDÊNCIAS POR PESSOA', ''];
    Object.keys(contagem).sort().forEach(k => linhas.push(`• ${k}: ${contagem[k]} item(ns)`));
    linhas.push('', 'Dica: mande /equipe Karen (ou pergunte por áudio: "o que está com a Karen?").');
    return linhas.join('\n');
  }
  const lista = abertas
    .filter(c => String(c.assignee || '').toLowerCase().indexOf(alvo) >= 0)
    .sort((a, b) => String(a.due || '9999').localeCompare(String(b.due || '9999')));
  if (!lista.length) return `✅ Nenhuma pendência aberta com "${nomeFiltro}"!`;
  const linhas = [`👤 PENDÊNCIAS COM ${nomeFiltro.toUpperCase()} (${lista.length})`, ''];
  lista.forEach(c => {
    const prox = (c.checklist || []).find(s => !s.done);
    linhas.push(`• [${c.front}] ${c.title} · ${fmtDateBRGs_(c.due)}${prox ? '\n   ▶ ' + prox.text : ''}`);
  });
  return linhas.join('\n');
}

function tratarWebhookTelegram_(update) {
  const msg = update.message || update.edited_message;
  if (!msg || !msg.chat) return;
  const chatId = String(msg.chat.id);
  const props = PropertiesService.getScriptProperties();
  const allowedId = String(props.getProperty('TELEGRAM_ALLOWED_CHAT_ID') || '').trim();
  const text = String(msg.text || msg.caption || '').trim();

  // Comando de vínculo seguro: /autorizar SEU_PIN
  if (/^\/autorizar\s+/i.test(text)) {
    const pinInformado = text.replace(/^\/autorizar\s+/i, '').trim();
    if (validarPin_(pinInformado)) {
      props.setProperty('TELEGRAM_ALLOWED_CHAT_ID', chatId);
      enviarMensagemTelegram_(chatId, '✅ Assistente Mateus vinculado com segurança!\n\nMande áudios (de 5s ou vários minutos), textos ou encaminhe mensagens de clientes. Use /hoje, /cobrar, /processos ou /equipe Karen para consultar na hora.');
    } else {
      enviarMensagemTelegram_(chatId, '❌ PIN incorreto.');
    }
    return;
  }

  if (/^\/(start|ajuda|help)\b/i.test(text)) {
    if (allowedId === chatId) {
      enviarMensagemTelegram_(chatId, [
        '👋 Assistente Central Mateus pronto!',
        '',
        '🎙️ Pode mandar ÁUDIO ou TEXTO:',
        '• Lançar 1 ou várias tarefas de uma vez',
        '• Criar processo (abertura, alteração, troca de contador, consultoria)',
        '• Agendar reunião na Google Agenda ou criar Lead no CRM',
        '• Perguntar por voz: "O que tenho hoje?" ou "O que está com a Karen?"',
        '',
        '⚡ Comandos rápidos:',
        '/hoje · /cobrar · /processos · /equipe Karen'
      ].join('\n'));
    } else {
      enviarMensagemTelegram_(chatId, '🔒 Bot privado.\nPara vincular sua conta, envie:\n/autorizar SEU_PIN');
    }
    return;
  }

  // Bloqueia qualquer pessoa que não seja o Mateus
  if (!allowedId || allowedId !== chatId) {
    enviarMensagemTelegram_(chatId, '🔒 Acesso não autorizado. Vincule com: /autorizar SEU_PIN');
    return;
  }

  // Comandos rápidos de consulta (funcionam mesmo sem Gemini!)
  if (/^\/hoje\b/i.test(text)) { enviarMensagemTelegram_(chatId, resumoHojeTelegram_()); return; }
  if (/^\/cobrar\b/i.test(text)) { enviarMensagemTelegram_(chatId, resumoCobrarTelegram_()); return; }
  if (/^\/processos\b/i.test(text)) { enviarMensagemTelegram_(chatId, resumoProcessosTelegram_()); return; }
  if (/^\/equipe\b/i.test(text)) {
    const pessoa = text.replace(/^\/equipe\s*/i, '').trim();
    enviarMensagemTelegram_(chatId, resumoEquipeTelegram_(pessoa));
    return;
  }

  const geminiKey = String(props.getProperty('GEMINI_API_KEY') || '').trim();

  // Áudio / Nota de Voz (aceita áudios curtos ou longos de vários minutos!)
  if (msg.voice || msg.audio) {
    if (!geminiKey) {
      enviarMensagemTelegram_(chatId, '🎙️ Para transcrever áudios, adicione sua chave gratuita GEMINI_API_KEY nas Propriedades do Apps Script. (Por texto e comandos /hoje /cobrar já funciona!)');
      return;
    }
    try {
      const fileId = (msg.voice && msg.voice.file_id) || (msg.audio && msg.audio.file_id);
      const mime = (msg.voice && msg.voice.mime_type) || (msg.audio && msg.audio.mime_type) || 'audio/ogg';
      const parsed = interpretarComGemini_(geminiKey, null, baixarArquivoTelegramBase64_(fileId), mime);
      enviarMensagemTelegram_(chatId, executarRespostaAssistente_(parsed, 'Telegram Áudio'));
    } catch (err) {
      enviarMensagemTelegram_(chatId, '⚠️ Erro ao processar áudio: ' + err.message);
    }
    return;
  }

  // Texto ou mensagem encaminhada
  if (text) {
    try {
      if (geminiKey) {
        const parsed = interpretarComGemini_(geminiKey, text, null, null);
        enviarMensagemTelegram_(chatId, executarRespostaAssistente_(parsed, 'Telegram'));
      } else {
        const res = capturaRapida_(text, 'Telegram');
        enviarMensagemTelegram_(chatId, `✅ Capturado na Central!\n📌 ${text}\n🆔 ${res && res.id ? res.id : 'Agenda'}`);
      }
    } catch (err) {
      const res = capturaRapida_(text, 'Telegram');
      enviarMensagemTelegram_(chatId, `✅ Capturado (modo rápido):\n📌 ${text}\n🆔 ${res && res.id ? res.id : 'OK'}`);
    }
  }
}

function baixarArquivoTelegramBase64_(fileId) {
  const token = String(PropertiesService.getScriptProperties().getProperty('TELEGRAM_BOT_TOKEN') || '').trim();
  const infoRes = UrlFetchApp.fetch(`https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(fileId)}`);
  const info = JSON.parse(infoRes.getContentText());
  if (!info.ok || !info.result || !info.result.file_path) throw new Error('Não foi possível baixar o áudio do Telegram.');
  const fileRes = UrlFetchApp.fetch(`https://api.telegram.org/file/bot${token}/${info.result.file_path}`);
  return Utilities.base64Encode(fileRes.getBlob().getBytes());
}

function interpretarComGemini_(apiKey, texto, audioBase64, audioMime) {
  const hoje = fmtDate_(new Date());
  const prompt = [
    `Você é o assistente pessoal do Mateus Cozer (contador e empresário em Florianópolis). Hoje é ${hoje}.`,
    'Analise o texto ou áudio (que pode conter 1 pergunta OU 1 ou várias demandas de uma vez) e retorne APENAS um JSON válido (sem markdown):',
    '{',
    '  "intent": "create" ou "query",',
    '  "queryType": "hoje|cobrar|processos|equipe" (só quando intent="query"),',
    '  "person": "nome da pessoa se queryType=equipe, senão vazio",',
    '  "items": [',
    '    {"kind":"task|process|lead|event","title":"título curto e claro","front":"SR|Otimize|Sette|Reforma|Particular","assignee":"Comigo|Karen|Nicolas|Tiago|Elizandra|Kalleo|Anilton|Graciele|Cliente","type":"Tarefa|Follow-up|Entrega/prazo|Marcar reunião|Processo","processModel":"Abertura|Onboarding|Alteração|Consultoria|Livre","priority":"1|2|3|4","due":"YYYY-MM-DD","startHour":14,"startMinute":0,"durationMin":60,"temp":"Quente|Morno|Frio","value":0,"notes":"contexto extra se houver"}',
    '  ]',
    '}',
    'Regras:',
    '- Se o Mateus estiver PERGUNTANDO algo sobre a agenda, cobranças, processos ou pendências de alguém da equipe, use intent="query".',
    '- Se o Mateus mencionar várias tarefas/reuniões no mesmo áudio, coloque TODAS separadas dentro de items[].',
    '- Use kind="process" quando for abertura de empresa, alteração/baixa contratual, troca de contador/onboarding ou consultoria longa para acompanhar etapas.',
    '- Use kind="event" somente se pedir para marcar compromisso com horário específico.',
    '- Use kind="lead" se mencionar lead, prospect, orçamento ou proposta comercial.',
    '- Frentes: SR (Karen, Elizandra, Kalleo, Anilton, Graciele, Rafael), Otimize (Nicolas), Sette (internacional, cripto, saída fiscal), Reforma (Tiago), Particular (pessoal).',
    '- Prioridade: 1=Prazo legal/multa, 2=Cliente/receita, 3=Crescimento, 4=Resto.'
  ].join('\n');

  const parts = [{ text: prompt }];
  if (texto) parts.push({ text: 'Mensagem do Mateus: ' + texto });
  if (audioBase64) parts.push({ inline_data: { mime_type: audioMime || 'audio/ogg', data: audioBase64 } });

  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`;
  const resp = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({
      contents: [{ parts: parts }],
      generationConfig: { responseMimeType: 'application/json', temperature: 0.1 }
    }),
    muteHttpExceptions: true
  });
  const data = JSON.parse(resp.getContentText());
  const raw = data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts && data.candidates[0].content.parts[0] && data.candidates[0].content.parts[0].text;
  if (!raw) throw new Error('Resposta vazia da Gemini API.');
  return JSON.parse(raw.replace(/^```json\s*/i, '').replace(/```$/i, '').trim());
}

function executarRespostaAssistente_(parsed, origem) {
  if (parsed && parsed.intent === 'query') {
    if (parsed.queryType === 'cobrar') return resumoCobrarTelegram_();
    if (parsed.queryType === 'processos') return resumoProcessosTelegram_();
    if (parsed.queryType === 'equipe') return resumoEquipeTelegram_(parsed.person || '');
    return resumoHojeTelegram_();
  }
  const items = Array.isArray(parsed && parsed.items) ? parsed.items : (parsed && parsed.title ? [parsed] : []);
  if (!items.length) return '🤔 Não identifiquei nenhuma tarefa, compromisso ou consulta nesse áudio/texto.';
  const resumos = items.map(item => salvarItemClassificado_(item, origem));
  return resumos.join('\n\n');
}

function salvarItemClassificado_(p, origem) {
  const front = ['SR', 'Otimize', 'Sette', 'Reforma', 'Particular'].indexOf(p.front) >= 0 ? p.front : 'Otimize';
  const due = /^\d{4}-\d{2}-\d{2}$/.test(String(p.due || '')) ? p.due : fmtDate_(new Date());

  if (p.kind === 'event' && p.startHour != null) {
    const startMin = Number(p.startHour) * 60 + Number(p.startMinute || 0);
    const dur = Number(p.durationMin || 60);
    criarEventoAgenda_({ date: due, startMin, durationMin: dur, title: p.title || 'Reunião', front, description: p.notes || '' }, origem);
    return `📅 Agendado no Google Agenda!\n📌 ${p.title}\n🏢 ${front} · ${fmtDateBRGs_(due)} às ${String(p.startHour).padStart(2, '0')}:${String(p.startMinute || 0).padStart(2, '0')}`;
  }

  if (p.kind === 'lead') {
    const r = criarLead_({
      name: p.title || 'Novo Lead', contact: 'Via Telegram', origin: 'WhatsApp',
      front: front === 'Particular' ? 'Otimize' : front,
      temp: ['Quente', 'Morno', 'Frio'].indexOf(p.temp) >= 0 ? p.temp : 'Morno',
      stage: 'novo', value: Number(p.value || 0), unit: '/mês', nextDate: due, nextStep: p.notes || 'Qualificar lead'
    }, origem);
    return `💼 Lead salvo no CRM (${r.id})!\n📌 ${p.title}\n🏢 ${front} · ${p.temp || 'Morno'} · Retorno ${fmtDateBRGs_(due)}`;
  }

  const assignee = p.assignee || 'Comigo';
  if (p.kind === 'process' || p.type === 'Processo') {
    const model = PROCESS_TEMPLATES_GS[p.processModel] ? p.processModel : 'Abertura';
    const checklist = PROCESS_TEMPLATES_GS[model].map(t => ({ text: t, done: false }));
    const r = criarDemanda_({
      title: p.title || 'Novo Processo', front, type: 'Processo', processModel: model,
      priority: '2', due: addDiasUteis_(due, 2), assignee, notes: p.notes || '',
      checklist, stage: 'waiting'
    }, origem);
    return `📋 Processo criado (${r.id} · ${model})!\n📌 ${p.title}\n🏢 ${front} · 👤 ${assignee} · ${checklist.length} etapas prontas`;
  }

  const r = criarDemanda_({
    title: p.title || 'Nova demanda', front,
    type: p.type || (assignee !== 'Comigo' ? 'Follow-up' : 'Tarefa'),
    priority: ['1', '2', '3', '4'].indexOf(String(p.priority)) >= 0 ? String(p.priority) : '2',
    due, assignee, notes: p.notes || '',
    stage: (p.type === 'Follow-up' || assignee !== 'Comigo') ? 'waiting' : 'inbox'
  }, origem);
  return `✅ Demanda criada (${r.id})!\n📌 ${p.title}\n🏢 ${front} · 👤 ${assignee} · 📅 ${fmtDateBRGs_(due)}`;
}
