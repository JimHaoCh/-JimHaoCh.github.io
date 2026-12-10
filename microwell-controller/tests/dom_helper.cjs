'use strict';
/* Small test DOM for behavior only. It does not implement CSS layout or painting. */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');

function makeEvent(type, properties = {}) {
  return Object.assign({ type, defaultPrevented: false, returnValue: undefined,
    preventDefault() { this.defaultPrevented = true; }, stopPropagation() {} }, properties);
}

class EventTarget {
  constructor() { this.listeners = new Map(); }
  addEventListener(type, callback) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(callback);
  }
  dispatchEvent(event) {
    if (!event.target) event.target = this;
    event.currentTarget = this;
    event.pending = [];
    for (const callback of this.listeners.get(event.type) || []) {
      const value = callback.call(this, event);
      if (value && typeof value.then === 'function') event.pending.push(value);
    }
    return !event.defaultPrevented;
  }
}

class TextNode {
  constructor(text, ownerDocument) { this.nodeType = 3; this.textContent = String(text); this.ownerDocument = ownerDocument; this.parentNode = null; }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
}

function matchSimple(node, selector) {
  if (!node || node.nodeType !== 1) return false;
  selector = selector.trim();
  if (selector.endsWith(':checked')) {
    if (!node.checked) return false;
    selector = selector.slice(0, -8);
  }
  const attrs = [];
  selector = selector.replace(/\[([\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]+)))?\]/g, (_, name, double, single, bare) => {
    attrs.push([name, double ?? single ?? bare]); return '';
  });
  for (const [name, value] of attrs) {
    if (!node.hasAttribute(name) || (value !== undefined && node.getAttribute(name) !== value)) return false;
  }
  const id = selector.match(/#([\w-]+)/);
  if (id && node.id !== id[1]) return false;
  const classes = [...selector.matchAll(/\.([\w-]+)/g)].map(match => match[1]);
  if (classes.some(name => !node.classList.contains(name))) return false;
  const tag = selector.replace(/#[\w-]+|\.[\w-]+/g, '').trim();
  return !tag || tag === '*' || node.tagName.toLowerCase() === tag.toLowerCase();
}

function matches(node, selector) {
  return selector.split(',').some(part => {
    const chain = part.trim().split(/\s+(?![^\[]*\])/);
    let cursor = node;
    if (!matchSimple(cursor, chain.pop())) return false;
    while (chain.length) {
      const wanted = chain.pop();
      cursor = cursor.parentNode;
      while (cursor && !matchSimple(cursor, wanted)) cursor = cursor.parentNode;
      if (!cursor) return false;
    }
    return true;
  });
}

class Element extends EventTarget {
  constructor(tag, ownerDocument) {
    super(); this.nodeType = 1; this.tagName = tag.toUpperCase(); this.ownerDocument = ownerDocument;
    this.parentNode = null; this.childNodes = []; this.attributes = new Map(); this.style = {};
    this._value = undefined; this._checked = false; this._disabled = false; this._hidden = false;
    this.scrollTop = 0; this.scrollHeight = 0;
    this.dataset = new Proxy({}, {
      get: (_, key) => this.getAttribute('data-' + String(key).replace(/[A-Z]/g, letter => '-' + letter.toLowerCase())) ?? undefined,
      set: (_, key, value) => { this.setAttribute('data-' + String(key).replace(/[A-Z]/g, letter => '-' + letter.toLowerCase()), value); return true; }
    });
    const tokens = () => this.className.split(/\s+/).filter(Boolean);
    this.classList = {
      contains: name => tokens().includes(name),
      add: (...names) => { this.className = [...new Set([...tokens(), ...names])].join(' '); },
      remove: (...names) => { this.className = tokens().filter(name => !names.includes(name)).join(' '); },
      toggle: (name, force) => {
        const on = force === undefined ? !tokens().includes(name) : Boolean(force);
        if (on) this.classList.add(name); else this.classList.remove(name);
        return on;
      }
    };
  }
  get id() { return this.getAttribute('id') || ''; }
  set id(value) { this.setAttribute('id', value); }
  get className() { return this.getAttribute('class') || ''; }
  set className(value) { this.setAttribute('class', value); }
  get type() { return this.getAttribute('type') || ''; }
  set type(value) { this.setAttribute('type', value); }
  get name() { return this.getAttribute('name') || ''; }
  set name(value) { this.setAttribute('name', value); }
  get disabled() { return this._disabled || this.hasAttribute('disabled'); }
  set disabled(value) { this._disabled = Boolean(value); if (value) this.attributes.set('disabled', ''); else this.attributes.delete('disabled'); }
  get hidden() { return this._hidden || this.hasAttribute('hidden'); }
  set hidden(value) { this._hidden = Boolean(value); if (value) this.attributes.set('hidden', ''); else this.attributes.delete('hidden'); }
  get checked() { return this._checked || this.hasAttribute('checked'); }
  set checked(value) { this._checked = Boolean(value); if (value) this.attributes.set('checked', ''); else this.attributes.delete('checked'); }
  get children() { return this.childNodes.filter(node => node.nodeType === 1); }
  get firstChild() { return this.childNodes[0] || null; }
  get textContent() { return this.childNodes.map(node => node.textContent).join(''); }
  set textContent(value) { this.replaceChildren(new TextNode(value === null ? '' : value, this.ownerDocument)); }
  get value() {
    if (this.tagName === 'SELECT') {
      const options = this.querySelectorAll('option');
      if (this._value !== undefined) return options.some(option => option.value === this._value) ? this._value : '';
      const selected = options.find(option => option.hasAttribute('selected')) || options[0];
      return selected ? selected.value : '';
    }
    if (this._value !== undefined) return this._value;
    if (this.tagName === 'OPTION') return this.getAttribute('value') ?? this.textContent;
    return this.getAttribute('value') || '';
  }
  set value(value) {
    let text = String(value);
    if (this.tagName === 'INPUT' && this.type === 'number' && text && !Number.isFinite(Number(text))) text = '';
    this._value = text;
    if (this.tagName === 'OPTION') this.attributes.set('value', text);
  }
  setAttribute(name, value) { this.attributes.set(String(name).toLowerCase(), String(value)); }
  getAttribute(name) { return this.attributes.get(String(name).toLowerCase()) ?? null; }
  hasAttribute(name) { return this.attributes.has(String(name).toLowerCase()); }
  removeAttribute(name) { this.attributes.delete(String(name).toLowerCase()); }
  append(...nodes) { for (let node of nodes) { if (typeof node !== 'object') node = new TextNode(node, this.ownerDocument); this.appendChild(node); } }
  appendChild(node) {
    if (node.parentNode) node.parentNode.removeChild(node);
    this.childNodes.push(node); node.parentNode = this; return node;
  }
  removeChild(node) { const index = this.childNodes.indexOf(node); if (index >= 0) this.childNodes.splice(index, 1); node.parentNode = null; return node; }
  replaceChildren(...nodes) { for (const node of this.childNodes) node.parentNode = null; this.childNodes = []; this.append(...nodes); }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  matches(selector) { return matches(this, selector); }
  querySelectorAll(selector) {
    const result = [];
    function walk(parent) { for (const child of parent.children) { if (matches(child, selector)) result.push(child); walk(child); } }
    walk(this); return result;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  click() {
    if (this.disabled) return;
    if (this.tagName === 'A') this.ownerDocument.downloads.push({ filename: this.download, href: this.href });
    this.dispatchEvent(makeEvent('click'));
  }
  focus() { this.ownerDocument.activeElement = this; }
  scrollIntoView() {}
}

class Document extends Element {
  constructor() { super('document', null); this.nodeType = 9; this.ownerDocument = this; this.downloads = []; this.activeElement = null; }
  createElement(tag) { return new Element(tag, this); }
  createTextNode(value) { return new TextNode(value, this); }
  getElementById(id) { return this.querySelector('#' + id); }
  get body() { return this.querySelector('body'); }
}

function decode(value) {
  return value.replace(/&(?:amp|quot|apos|lt|gt|#\d+|#x[\da-fA-F]+);/g, entity => {
    const named = { '&amp;': '&', '&quot;': '"', '&apos;': "'", '&lt;': '<', '&gt;': '>' };
    if (named[entity]) return named[entity];
    return String.fromCodePoint(entity.startsWith('&#x') ? parseInt(entity.slice(3, -1), 16) : parseInt(entity.slice(2, -1), 10));
  });
}

function parseHtml(source) {
  const document = new Document();
  const stack = [document];
  const voidTags = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
  for (const token of source.match(/<!--[\s\S]*?-->|<![^>]*>|<[^>]+>|[^<]+/g) || []) {
    if (token.startsWith('<!')) continue;
    if (token.startsWith('</')) {
      const tag = token.match(/^<\/\s*([^\s>]+)/)[1].toUpperCase();
      for (let index = stack.length - 1; index > 0; index--) if (stack[index].tagName === tag) { stack.length = index; break; }
    } else if (token.startsWith('<')) {
      const match = token.match(/^<\s*([^\s/>]+)([\s\S]*)>$/);
      if (!match) continue;
      const tag = match[1].toLowerCase();
      const node = document.createElement(tag);
      for (const attr of match[2].matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
        node.setAttribute(attr[1], decode(attr[2] ?? attr[3] ?? attr[4] ?? ''));
      }
      stack.at(-1).append(node);
      if (!voidTags.has(tag) && !token.endsWith('/>')) stack.push(node);
    } else stack.at(-1).append(document.createTextNode(decode(token)));
  }
  return document;
}

function createApp(options = {}) {
  const web = path.join(__dirname, '../web');
  const document = parseHtml(fs.readFileSync(path.join(web, 'index.html'), 'utf8'));
  const storage = new Map(Object.entries(options.storage || {}));
  if (!options.defaultLanguage && !storage.has('microwell-ui-language')) storage.set('microwell-ui-language', options.language || 'en');
  const windowEvents = new EventTarget();
  const frames = new Map();
  const blobs = new Map();
  const requests = [];
  let now = 0, frameId = 0, blobId = 0;
  const context = {
    document, console, TextEncoder, Blob, Date, Intl,
    crypto: { randomUUID: crypto.randomUUID },
    location: { protocol: options.protocol || 'file:' },
    performance: { now: () => now },
    localStorage: {
      getItem(key) { if (options.failGet) throw new Error('storage unavailable'); return storage.get(key) ?? null; },
      setItem(key, value) { if (options.failSet) throw new Error('quota exceeded'); storage.set(key, String(value)); }
    },
    fetch: async (...args) => {
      requests.push(args);
      if (options.fetch) return options.fetch(...args);
      if (args[0] === '/api/run-status') return { ok:true, status:200, json:async()=>options.initialHardwareStatus || {state:'idle',events:[],physicalStopConfirmed:false} };
      throw new Error('Network must not be used during offline UI tests');
    },
    URL: { createObjectURL(blob) { const id = 'blob:test-' + (++blobId); blobs.set(id, blob); return id; }, revokeObjectURL() {} },
    requestAnimationFrame(callback) { frames.set(++frameId, callback); return frameId; },
    cancelAnimationFrame(id) { frames.delete(id); },
    setTimeout() { return 1; },
    clearTimeout() {},
    addEventListener: windowEvents.addEventListener.bind(windowEvents)
  };
  context.window = context;
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(web, 'i18n.js'), 'utf8'), context, { filename: 'i18n.js', timeout: 5000 });
  vm.runInContext(fs.readFileSync(path.join(web, 'core.js'), 'utf8'), context, { filename: 'core.js', timeout: 5000 });
  vm.runInContext(fs.readFileSync(path.join(web, 'app.js'), 'utf8'), context, { filename: 'app.js', timeout: 5000 });
  const $ = id => { const node = document.getElementById(id); if (!node) throw new Error('DOM node missing: ' + id); return node; };
  function fire(target, type, properties) { const event = makeEvent(type, properties); target.dispatchEvent(event); return event; }
  function frame(seconds) { now += seconds * 1000; const pending = [...frames.values()]; frames.clear(); for (const callback of pending) callback(now); }
  function data(value) { return JSON.parse(JSON.stringify(value)); }
  return { document, context, $, fire, frame, storage, requests, blobs, ready:context.MicrowellUI.whenReady(),
    change(id, value) { const node = $(id); node.value = value; return fire(node, 'change'); },
    click(id) { $(id).click(); },
    leave() { const event = makeEvent('beforeunload'); windowEvents.dispatchEvent(event); return event; },
    getProject() { return data(context.MicrowellUI.getProject()); },
    getRecord() { return data(context.MicrowellUI.getRunRecord()); },
    getState() { return data(context.MicrowellUI.getState()); }
  };
}

module.exports = { createApp, makeEvent };
