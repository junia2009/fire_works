// 設定パネルの生成。スキーマを渡すと DOM を組み立てて config を書き換える。

function el(tag, cls, parent) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (parent) parent.appendChild(n);
  return n;
}

export function buildPanel(root, schema, config, onChange) {
  const refs = {};

  for (const group of schema) {
    const g = el('section', 'group', root);
    const head = el('button', 'group-head', g);
    head.type = 'button';
    head.innerHTML = `<span>${group.title}</span><span class="chev">▾</span>`;
    const body = el('div', 'group-body', g);
    if (group.collapsed) g.classList.add('collapsed');
    head.addEventListener('click', () => g.classList.toggle('collapsed'));

    for (const c of group.controls) {
      if (c.type === 'slider') {
        const row = el('div', 'ctrl', body);
        const lab = el('label', 'ctrl-label', row);
        const name = el('span', '', lab);
        name.textContent = c.label;
        const val = el('span', 'ctrl-value', lab);
        const input = el('input', '', row);
        input.type = 'range';
        input.min = c.min; input.max = c.max; input.step = c.step;
        input.value = config[c.key];
        const fmt = c.format || ((v) => `${(+v).toFixed(c.digits ?? 2)}${c.unit || ''}`);
        const sync = () => { val.textContent = fmt(config[c.key]); };
        input.addEventListener('input', () => {
          config[c.key] = parseFloat(input.value);
          sync();
          onChange(c.key, config[c.key]);
        });
        sync();
        refs[c.key] = { input, sync };

      } else if (c.type === 'toggle') {
        const row = el('label', 'ctrl ctrl-toggle', body);
        const name = el('span', '', row);
        name.textContent = c.label;
        const input = el('input', '', row);
        input.type = 'checkbox';
        input.checked = !!config[c.key];
        input.addEventListener('change', () => {
          config[c.key] = input.checked;
          onChange(c.key, config[c.key]);
        });
        refs[c.key] = { input, sync: () => { input.checked = !!config[c.key]; } };

      } else if (c.type === 'select') {
        const row = el('div', 'ctrl', body);
        const lab = el('label', 'ctrl-label', row);
        const name = el('span', '', lab);
        name.textContent = c.label;
        const sel = el('select', '', row);
        for (const opt of c.options) {
          const o = el('option', '', sel);
          o.value = opt.value;
          o.textContent = opt.label;
        }
        sel.value = config[c.key];
        sel.addEventListener('change', () => {
          config[c.key] = sel.value;
          onChange(c.key, config[c.key]);
        });
        refs[c.key] = { input: sel, sync: () => { sel.value = config[c.key]; } };

      } else if (c.type === 'buttons') {
        const row = el('div', 'ctrl btn-row', body);
        for (const b of c.buttons) {
          const btn = el('button', 'btn' + (b.primary ? ' primary' : ''), row);
          btn.type = 'button';
          btn.textContent = b.label;
          btn.addEventListener('click', () => b.action());
          if (b.id) refs[b.id] = { input: btn };
        }

      } else if (c.type === 'note') {
        const p = el('p', 'note', body);
        p.innerHTML = c.text;
      }
    }
  }

  return {
    refs,
    syncAll() { for (const k in refs) refs[k].sync && refs[k].sync(); },
  };
}
