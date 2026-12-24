// Actualiza los datos de index.html desde IMA (Santa Catarina) y CETESB (San Pablo).
// Lo ejecuta GitHub cada 6 horas (.github/workflows/actualizar.yml). También: node actualizar.mjs
// Cada estado se controla por separado: si uno falla, conserva sus últimos datos correctos.
import { readFileSync, writeFileSync } from 'node:fs';

const HTML = new URL('index.html', import.meta.url);
const IMA = 'https://balneabilidade.ima.sc.gov.br/relatorio/';
const CETESB = 'https://services2.arcgis.com/BEvb0JJKmqoSCmHW/arcgis/rest/services/Praias_Litor%C3%A2neas_visualiza%C3%A7%C3%A3o/FeatureServer/0/query?where=1%3D1&outFields=id_praia,municipio,praia,qualidade,data_amostra_final,data_atual&outSR=4326&orderByFields=ordem&f=json';
const LINEA = /^const DATOS = (\{.*\}); \/\/@DATOS/m;

async function pedir(url, opciones = {}) {
  let error;
  for (let intento = 0; intento < 3; intento++) {
    if (intento) await new Promise(r => setTimeout(r, 2000 * intento));
    try {
      const r = await fetch(url, { ...opciones, signal: AbortSignal.timeout(25000) });
      if (!r.ok) throw new Error(`la fuente respondió con el código ${r.status}`);
      return await r.json();
    } catch (e) {
      error = e;
    }
  }
  throw new Error(`Sin datos de la fuente: ${error.message}${error.cause ? ` (${error.cause.code || error.cause.message})` : ''}`);
}

const exigir = (ok, mensaje) => { if (!ok) throw new Error(mensaje); };
const texto = s => String(s ?? '').replace(/[<>]/g, '');
const redondo = n => Math.round(Number(n) * 1e6) / 1e6;
const esFecha = s => /^\d{4}-\d{2}-\d{2}$/.test(s);
const enCosta = (lat, lon) => lat > -30 && lat < -22 && lon > -50.5 && lon < -44;
const estado = c => String(c).startsWith('IMPR') ? 'N' : String(c).startsWith('PR') ? 'A' : 'S';
const contar = puntos => puntos.reduce((n, p) => (n[p[8]]++, n), { A: 0, N: 0, S: 0 });
const diaArgentino = ms => new Date(ms - 3 * 3600e3).toISOString().slice(0, 10);

async function santaCatarina() {
  const post = { method: 'POST', body: '', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } };
  const [lista, est] = await Promise.all([pedir(IMA + 'mapa', post), pedir(IMA + 'estatisticas', post)]);
  exigir(Array.isArray(lista) && est?.por_condicao && est.ultimo_relatorio?.numero, 'El IMA cambió el formato de sus datos.');
  const cambios = Array.isArray(est.mudancas?.pontos) ? est.mudancas.pontos : [];
  const antes = new Map(cambios.map(m => [m.CODIGO, estado(m.DE)]));
  const puntos = lista.map(p => {
    const lat = redondo(p.LATITUDE), lon = redondo(p.LONGITUDE), fecha = String(p.ULTIMA_COLETA).slice(0, 10);
    exigir(p.CODIGO && p.MUNICIPIO && p.BALNEARIO && p.CONDICAO && enCosta(lat, lon) && esFecha(fecha), 'Un punto del IMA llegó incompleto o con datos inválidos.');
    return [texto(p.CODIGO), texto(p.MUNICIPIO), texto(p.BALNEARIO), texto(p.PONTO_NOME), texto(p.LOCALIZACAO), lat, lon, fecha, estado(p.CONDICAO), antes.get(p.CODIGO) ?? '', 'SC'];
  });
  // Control: el mapa y las estadísticas del IMA tienen que coincidir.
  const n = contar(puntos), oficial = { A: 0, N: 0, S: 0 };
  for (const [c, cantidad] of Object.entries(est.por_condicao)) oficial[estado(c)] += Number(cantidad);
  exigir(puntos.length >= 100 && puntos.length === Number(est.total_pontos) && n.A === oficial.A && n.N === oficial.N && n.A + n.N >= 100,
    'Los totales no coinciden con las estadísticas del IMA.');
  const fecha = String(est.ultimo_relatorio.data).slice(0, 10);
  exigir(esFecha(fecha), 'El boletín del IMA no tiene una fecha válida.');
  return { fecha, boletin: texto(est.ultimo_relatorio.numero), puntos };
}

function nombre(x) {
  return texto(x).trim().toLowerCase()
    .replace(/(?<![\p{L}\p{N}'])\p{L}/gu, l => l.toUpperCase())
    .replace(/(?<= )(De|Da|Do|Dos|Das)(?= )/g, l => l.toLowerCase())
    .replaceAll('Afpesp', 'AFPESP').replaceAll('Sesc', 'SESC')
    .replace(/\s*-\s*(?=(Av\.|R\.|Rua|Trav|Pra.a|Col|Cond|Estr|Prox|Posto|Rio|Camping|Ilha|Indai|Vista|AFPESP))/g, ' - ');
}

async function sanPablo() {
  const { features } = await pedir(CETESB);
  exigir(Array.isArray(features) && features.length, 'CETESB no devolvió puntos.');
  const ultima = Math.max(...features.map(f => Number(f.attributes?.data_atual)));
  exigir(ultima > 0, 'La capa de CETESB cambió de formato.');
  const puntos = features.map(({ attributes: a, geometry: g }) => {
    const lat = redondo(g?.y), lon = redondo(g?.x), control = Number(a.data_amostra_final);
    exigir(a.id_praia && a.municipio && a.praia && control > 0 && enCosta(lat, lon), 'Un punto de CETESB llegó incompleto o con datos inválidos.');
    // Más de 60 días sin control: no se muestra como apto ni como no apto.
    const e = (ultima - control) / 864e5 > 60 ? 'S' : a.qualidade === 1 ? 'A' : a.qualidade === 0 ? 'N' : 'S';
    return [texto(a.id_praia), nombre(a.municipio), nombre(a.praia), '', '', lat, lon, diaArgentino(control), e, '', 'SP'];
  });
  const n = contar(puntos);
  exigir(puntos.length >= 150 && n.A + n.N >= 140, `Los datos de CETESB llegaron incompletos (${puntos.length} puntos).`);
  return { fecha: diaArgentino(ultima), puntos };
}

const html = readFileSync(HTML, 'utf8');
const hallado = html.match(LINEA);
exigir(hallado, 'No se encontró la línea de datos en index.html.');
const datos = JSON.parse(hallado[1]);
const [sc, sp] = await Promise.allSettled([santaCatarina(), sanPablo()]);
let bien = 0;

function aplicar(resultado, uf, titulo, campoFecha, campoHora) {
  try {
    if (resultado.status === 'rejected') throw resultado.reason;
    const { fecha, puntos, boletin } = resultado.value;
    exigir(fecha >= datos[campoFecha], 'La fuente devolvió datos anteriores a los publicados.');
    const otros = datos.puntos.filter(p => p[10] !== uf);
    datos.puntos = uf === 'SC' ? [...puntos, ...otros] : [...otros, ...puntos];
    datos[campoFecha] = fecha;
    datos[campoHora] = Date.now();
    if (boletin) datos.boletin = boletin;
    bien++;
    const n = contar(puntos);
    console.log(`${titulo}: datos del ${fecha}. ${puntos.length} puntos: ${n.A} aptos, ${n.N} no aptos, ${n.S} sin control vigente.`);
  } catch (e) {
    process.exitCode = 1; // GitHub marca la falla y avisa por correo
    console.log(`::error title=${titulo}::${e.message} Se conservan los últimos datos correctos.`);
  }
}
aplicar(sc, 'SC', 'Santa Catarina', 'fechaBoletin', 'horaSc');
aplicar(sp, 'SP', 'San Pablo', 'fechaSp', 'horaSp');

if (bien) {
  // Se informa la consulta más antigua de las dos.
  datos.consulta = new Date(Math.min(datos.horaSc, datos.horaSp) - 3 * 3600e3).toISOString()
    .replace(/^(\d+)-(\d+)-(\d+)T(\d+:\d+).*/, '$3/$2/$1 $4');
  const linea = `const DATOS = ${JSON.stringify(datos).replaceAll('<', '\\u003c')}; //@DATOS`;
  writeFileSync(HTML, html.replace(LINEA, () => linea));
}
