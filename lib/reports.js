import { parse } from 'csv-parse/sync';
import readXlsxFile from 'read-excel-file/node';

const text = value => String(value ?? '').trim();
const key = value => text(value).normalize('NFD').replace(/\p{M}/gu, '')
  .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const fields = {
  id: ['id de movimiento', 'id movimiento', 'id', 'identificador de movimiento', 'movement id'],
  date: ['fecha y hora', 'fecha', 'fecha de movimiento', 'fecha de operacion', 'fecha hora', 'fecha de transaccion', 'date', 'datetime'],
  type: ['tipo', 'tipo de movimiento', 'tipo de operacion', 'tipo de transaccion', 'movimiento', 'type'],
  concept: ['concepto', 'descripcion', 'detalle', 'concept', 'description'],
  amount: ['importe', 'monto', 'monto del movimiento', 'amount'],
  category: ['categoria', 'rubro', 'category'],
  reference: ['referencia', 'referencia bancaria', 'clave de rastreo', 'reference'],
  notes: ['observaciones', 'notas', 'notes'],
  currency: ['moneda', 'divisa', 'currency'],
  receipt: ['folio', 'folio clip', 'folio de clip', 'folio de venta', 'folio del recibo', 'folio de recibo', 'numero de recibo', 'no de recibo', 'receipt', 'receipt no'],
  fee: ['comision', 'comision clip', 'comision sin iva', 'comision de clip', 'fee'],
  vat: ['iva', 'iva de comision', 'iva de la comision', 'iva sobre comision', 'iva comision', 'vat'],
  refund: ['devolucion', 'devoluciones', 'monto devuelto', 'reembolso', 'reembolsos', 'refund'],
  gross: ['bruto', 'monto bruto', 'importe bruto', 'venta bruta', 'gross'],
  net: ['neto', 'monto neto', 'importe neto', 'venta neta', 'net'],
};
const aliases = new Map(Object.entries(fields).flatMap(([name, values]) => values.map(v => [v, name])));
const amounts = ['fee', 'vat', 'refund', 'gross', 'net'];
const categories = new Map([
  ['Egreso', ['egreso', 'gasto', 'compra', 'pago de servicio', 'pago de servicios', 'cargo por compra', 'comision bancaria']],
  ['Entrada no venta', ['entrada no venta', 'entrada no comercial', 'ingreso no venta', 'entrada ajena a venta']],
  ['Traspaso propio', ['traspaso propio', 'transferencia propia', 'transferencia entre cuentas propias', 'traspaso entre cuentas propias']],
  ['Por clasificar', ['transferencia', 'transferencia enviada', 'transferencia recibida', 'spei', 'spei enviado', 'spei recibido',
    'transferencia spei', 'traspaso', 'retiro', 'deposito', 'cargo', 'abono', 'por clasificar']],
].flatMap(([label, values]) => values.map(value => [value, label])));
const saleTypes = new Set(['ajuste de venta', 'ajuste venta', 'venta', 'venta clip', 'desglose de venta', 'comision de venta', 'devolucion de venta']);
const validCurrencies = new Set(['mxn', 'mx', 'pesos mexicanos', 'peso mexicano', 'mn', 'm n']);
const serial = ms => ms / 86400000 + 25569;
const local = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Monterrey', year: 'numeric',
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });

function parseDate(value) {
  // XLSX stores local calendar time without a zone. The reader wraps it as UTC.
  if (value instanceof Date) return serial(value.getTime());
  if (typeof value === 'number') return value >= 1 && value < 2958466 ? value : NaN;
  const match = /^(\d{4}|\d{1,2})[\/-](\d{1,2})[\/-](\d{1,2}|\d{4})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/i.exec(text(value));
  if (!match) return NaN;
  const [, first, month, last, hour = 0, minute = 0, second = 0, tz] = match;
  const [year, day] = first.length === 4 ? [Number(first), Number(last)] : [Number(last), Number(first)];
  const ms = Date.UTC(year, Number(month) - 1, day, +hour, +minute, +second);
  const check = new Date(ms);
  if (year < 1900 || check.getUTCFullYear() !== year || check.getUTCMonth() !== +month-1 ||
      check.getUTCDate() !== day || +hour > 23 || +minute > 59 || +second > 59) return NaN;
  if (!tz) return serial(ms);
  const instant = Date.parse(check.toISOString().slice(0, 19) + tz.toUpperCase());
  if (!Number.isFinite(instant)) return NaN;
  const p = Object.fromEntries(local.formatToParts(instant).map(({ type, value }) => [type, Number(value)]));
  return serial(Date.UTC(p.year, p.month-1, p.day, p.hour, p.minute, p.second));
}

function money(value) {
  if (!text(value)) return null;
  let s = text(value).replace(/\s/g, '').replace(/^(MXN|MX\$)|MXN$/gi, '');
  if (/^\(.*\)$/.test(s)) s = s.slice(1, -1);
  s = s.replace(/^(?:[+-]\$?|\$[+-]?)/, '');
  if (/^\d{1,3}(,\d{3})+(\.\d{1,2})?$/.test(s)) s = s.replaceAll(',', '');
  else if (/^\d{1,3}(\.\d{3})+,\d{1,2}$/.test(s)) s = s.replaceAll('.', '').replace(',', '.');
  else if (/^\d+,\d{1,2}$/.test(s)) s = s.replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(s) || !Number.isSafeInteger(Math.round(Number(s)*100))) return NaN;
  return Number(s);
}

function columns(row) {
  return row.map(value => aliases.get(key(value).replace(/ mxn$/, '')));
}
function isHeader(row) {
  const names = columns(row);
  return (names.includes('type') && names.includes('amount')) ||
    (names.includes('receipt') && names.some(name => amounts.includes(name)));
}
function readCsv(buffer) {
  const csv = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  const lines = csv.split(/\r?\n/).slice(0, 30);
  const delimiter = [',', ';', '\t'].find(d => lines.some(line => isHeader(line.split(d))));
  if (!delimiter) return [];
  return parse(csv, { delimiter, bom: true, relax_column_count: true, trim: true, max_record_size: 100000 });
}

// Each adjustment is a snapshot per receipt. Never add these rows to the sales feed.
export async function parseReport(buffer, filename) {
  const result = { movements: [], adjustments: [], issues: [] };
  const issue = (reference, reason) => result.issues.push({ reference, reason });
  const movements = new Map(), adjustments = new Map();
  function insert(map, id, item) {
    if (!map.has(id)) return map.set(id, item);
    if (JSON.stringify(map.get(id)) !== JSON.stringify(item)) {
      map.set(id, null);
      issue(id, 'Registros contradictorios con el mismo identificador. Verifica los totales.');
    }
  }
  const file = text(filename);
  let sheets;
  try {
    if (!buffer?.length || buffer.length > 10 * 1024 * 1024) throw new Error();
    if (/\.csv$/i.test(file)) sheets = [{ sheet: file, data: readCsv(buffer) }];
    else if (/\.xlsx$/i.test(file)) sheets = await readXlsxFile(Buffer.from(buffer));
    else throw new Error();
  } catch {
    issue(file, 'No se pudo leer el reporte. Usa CSV en UTF-8 o XLSX de hasta 10 MB.');
    return result;
  }
  for (const { sheet, data } of sheets) {
    const header = data.slice(0, 30).findIndex(isHeader);
    const label = sheet === file ? file : file + ' / ' + sheet;
    if (header < 0) {
      issue(label, 'No se reconocen los encabezados. Usa la plantilla de movimientos en MXN.');
      continue;
    }
    const names = columns(data[header]);
    const known = names.filter(Boolean);
    if (new Set(known).size !== known.length) {
      issue(label, 'Hay encabezados equivalentes repetidos. Usa una sola columna por campo.');
      continue;
    }
    if (data.slice(0,header+1).some(row => row.some(v => /\b(?:usd|eur|gbp|cad|cop|ars|brl|clp|pen)\b|[€£]/i.test(text(v))))) {
      issue(label, 'Hay otra moneda en el encabezado. Se requiere un reporte en MXN.');
      continue;
    }
    for (let i=header+1; i<data.length; i++) {
      const row = data[i];
      if (!row.some(x => text(x))) continue;
      const ref = label + ', fila ' + (i+1);
      if (row.slice(names.length).some(x => text(x))) {
        issue(ref,'Hay valores sin encabezado. Verifica el separador y los importes.');
        continue;
      }
      const r = Object.fromEntries(names.map((n,k) => [n,row[k]]).filter(([n]) => n));
      if (text(r.currency) && !validCurrencies.has(key(r.currency))) {
        issue(ref, 'Se requiere moneda MXN.');
        continue;
      }
      const typeKey = key(r.type);
      const receipt = text(r.receipt);
      if (saleTypes.has(typeKey) || (!typeKey && receipt)) {
        const detail = Object.fromEntries(amounts.map(k => [k,money(r[k])]));
        if (!receipt || (typeof r.receipt === 'number' && !Number.isSafeInteger(r.receipt)) ||
            !amounts.some(k => detail[k] !== null) || amounts.some(k => Number.isNaN(detail[k]))) {
          issue(ref, 'Faltan el folio o los importes válidos del desglose de la venta en MXN.');
          continue;
        }
        insert(adjustments, receipt, { receipt, ...detail });
        continue;
      }
      const id = text(r.id), date = parseDate(r.date), type = categories.get(typeKey);
      const concept = text(r.concept), amount = money(r.amount);
      if (!type || !id || (typeof r.id === 'number' && !Number.isSafeInteger(r.id)) ||
          !concept || !Number.isFinite(date) || !(amount > 0)) {
        issue(ref, 'Revisa ID, fecha, tipo, concepto e importe en MXN. El movimiento se omitió.');
        continue;
      }
      if (receipt && amounts.some(k => text(r[k]))) {
        issue(ref, 'Se mezclan una venta y un movimiento. Separa los registros para evitar duplicados.');
        continue;
      }
      if (type === 'Por clasificar') issue(id, 'Confirma si el movimiento corresponde a un gasto, una entrada o un traspaso propio.');
      insert(movements, id, { id, date, type, concept, amount, category: text(r.category), reference: text(r.reference), notes: text(r.notes) });
    }
  }
  result.movements = [...movements.values()].filter(Boolean);
  result.adjustments = [...adjustments.values()].filter(Boolean);
  if (!result.movements.length && !result.adjustments.length && !result.issues.length) issue(file,'No hay movimientos que importar.');
  return result;
}
