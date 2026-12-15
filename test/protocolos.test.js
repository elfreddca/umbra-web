import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const productos = read('protocolo/index.html');

function comprobarPago(html, clave) {
  const enlaces = html.match(/<a\b[^>]*>/g) ?? [];
  const pagos = enlaces.filter(a => a.includes('href="https://payhip.com/buy?link=' + clave + '"'));
  assert.equal(pagos.length, 1, 'Debe haber un pago directo para ' + clave);
  assert.doesNotMatch(pagos[0], /\btarget\s*=/i, 'El pago debe abrirse en la misma pestaña');
}

for (const [id, clave] of [['hombres', '7hO0o'], ['mujeres', 'Vg6Qr']]) {
  test('Pago directo y alternativa en Payhip para ' + id, () => {
    const tarjeta = productos.match(/<article\b[^>]*>[\s\S]*?<\/article>/g)
      .find(html => html.includes('id="' + id + '"'));
    comprobarPago(tarjeta, clave);
    assert.ok(tarjeta.includes('href="https://payhip.com/b/' + clave + '"'));
    for (const [, url] of tarjeta.matchAll(/href="(https:\/\/payhip\.com\/[^"]+)"/g)) {
      assert.ok(url.endsWith(clave), 'Cada tarjeta debe mostrar solo su propio protocolo');
    }
  });
}

test('El Blueprint lleva al pago directo de Hipertrofia', () => {
  comprobarPago(read('docs/blueprint_cliente.html'), '7hO0o');
});
