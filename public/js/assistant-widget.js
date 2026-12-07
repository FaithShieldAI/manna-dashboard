'use strict';
/* In-product marketing co-pilot widget (injected into /app). */
(function () {
  var fab = document.getElementById('d2rm-assistant-fab');
  var panel = document.getElementById('d2rm-assistant-panel');
  var msgs = document.getElementById('d2rm-assistant-msgs');
  var form = document.getElementById('d2rm-assistant-form');
  var input = document.getElementById('d2rm-assistant-input');
  var prov = document.getElementById('d2rm-assistant-prov');
  var history = [];
  var greeted = false;

  function H() {
    return { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' };
  }

  function addMsg(text, cls) {
    var d = document.createElement('div');
    d.className = 'd2rm-msg ' + cls;
    d.textContent = text;
    msgs.appendChild(d);
    msgs.scrollTop = msgs.scrollHeight;
    return d;
  }

  fetch('/api/assistant/status', { headers: { 'X-Requested-With': 'XMLHttpRequest' } })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      if (j && j.ok) prov.textContent = j.provider === 'Muse' ? MannaI18n.t('dash.js.scribe.powered_claude') : MannaI18n.t('dash.js.scribe.insights_engine');
    }).catch(function () {});

  fab.addEventListener('click', function () {
    panel.classList.toggle('open');
    if (panel.classList.contains('open') && !greeted) {
      greeted = true;
      addMsg(MannaI18n.t('dash.js.scribe.greeting_widget'), 'bot');
    }
    if (panel.classList.contains('open')) input.focus();
  });

  /* Render an NDJSON chat stream into the bubble as deltas arrive
     (2026-12-06: words appear as they are generated instead of after
     the whole answer). Resolves { reply, provider, model } from the
     final done event, or { error }. Falls back to the plain JSON
     shape when the server did not stream, so the widget works
     against either deploy. */
  function readStream(res, bubble) {
    var ct = res.headers.get('Content-Type') || '';
    if (ct.indexOf('application/x-ndjson') < 0 || !res.body || !res.body.getReader) {
      return res.json().then(function (j) {
        if (j && j.ok) return { reply: j.reply, provider: j.provider, model: j.model };
        return { error: (j && j.error) || 'server_error' };
      });
    }
    var reader = res.body.getReader();
    var decoder = new TextDecoder();
    var buffer = '';
    var text = '';
    var started = false;
    var doneEvt = null;
    var errEvt = null;
    function handleLine(line) {
      line = line.trim();
      if (!line) return;
      var evt;
      try { evt = JSON.parse(line); } catch (e) { return; }
      if (evt.type === 'delta' && typeof evt.text === 'string') {
        text += evt.text;
        bubble.textContent = started ? bubble.textContent + evt.text : evt.text;
        started = true;
        bubble.classList.remove('typing');
        msgs.scrollTop = msgs.scrollHeight;
      } else if (evt.type === 'done') {
        doneEvt = evt;
      } else if (evt.type === 'error') {
        errEvt = evt;
      }
    }
    function finish() {
      if (doneEvt) return { reply: doneEvt.reply || text, provider: doneEvt.provider, model: doneEvt.model };
      if (text) return { reply: text };
      return { error: (errEvt && errEvt.error) || 'server_error' };
    }
    function pump() {
      return reader.read().then(function (r) {
        if (r.done) {
          if (buffer) handleLine(buffer);
          return finish();
        }
        buffer += decoder.decode(r.value, { stream: true });
        var idx;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          handleLine(buffer.slice(0, idx));
          buffer = buffer.slice(idx + 1);
        }
        return pump();
      });
    }
    return pump();
  }

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var text = input.value.trim();
    if (!text) return;
    input.value = '';
    addMsg(text, 'user');
    var typing = addMsg(MannaI18n.t('dash.js.common.thinking'), 'bot typing');
    fetch('/api/assistant/chat', {
      method: 'POST',
      headers: H(),
      body: JSON.stringify({ message: text, history: history.slice(-10), stream: true }),
    }).then(function (r) { return readStream(r, typing); }).then(function (out) {
      if (out && !out.error && out.reply) {
        typing.classList.remove('typing');
        typing.textContent = out.reply;
        history.push({ role: 'user', content: text });
        history.push({ role: 'assistant', content: out.reply });
      } else {
        typing.remove();
        addMsg(MannaI18n.t('dash.js.common.assistant_error'), 'bot');
      }
    }).catch(function () {
      typing.remove();
      addMsg(MannaI18n.t('dash.js.common.network_error'), 'bot');
    });
  });
})();
