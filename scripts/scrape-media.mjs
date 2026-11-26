// Leest de publieke Google Photos share-pagina's van de albums in
// src/data/media.ts uit en schrijft de fotolijsten naar src/data/media.json.
//
// Draait in de media-sync workflow (nachtelijk) en lokaal met:
//   node scripts/scrape-media.mjs
// Vereist Node >= 22.18 (importeert media.ts rechtstreeks via type stripping).
//
// Er bestaat geen officiële API meer die bestaande albums kan uitlezen
// (Google schrapte de readonly-scope in maart 2025), dus dit script parseert
// de share-pagina zelf: elk media-item staat daar als ["<lh3-url>",breedte,hoogte].
//
// De share-pagina bevat alleen het eerste stuk van een album (hoogstens 300
// items, bij zware albums minder). De rest haalt het script op zoals de pagina
// dat zelf doet bij het scrollen: per vervolgpagina één aanroep van Google's
// interne batchexecute-endpoint, tot er geen vervolgtoken meer komt.
//
// Als Google die structuur ooit wijzigt, levert een album 0 foto's op of
// breekt de paginering; dit script behoudt dan de vorige data en eindigt met
// exitcode 1 zodat de workflow rood kleurt — de site blijft intussen gewoon
// werken.
//
// Vangnet tegen stil afkappen: Google geeft per album zelf een aantal items op
// (`total` in media.json). Levert de scrape er minder op, dan wordt de data
// wél geschreven, maar met een waarschuwing en eveneens exitcode 1. Dat alarm
// gaat alleen af wanneer het tekort nieuw is of groeit: sommige albums tellen
// items mee die Google publiek niet uitlevert, en zo'n vast, gekend tekort mag
// de workflow niet elke nacht rood kleuren.

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { albums } from '../src/data/media.ts';

const outputPath = fileURLToPath(new URL('../src/data/media.json', import.meta.url));
const userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';
const batchUrl = 'https://photos.google.com/_/PhotosUi/data/batchexecute';
// Ruim boven elk echt album (40 × 300 foto's); vangt een token dat blijft terugkomen.
const maxPages = 40;

let previous = {};
try {
  previous = JSON.parse(readFileSync(outputPath, 'utf8'));
} catch {
  // Geen bestaande media.json — eerste run.
}

// Elk media-item: ["https://lh3.googleusercontent.com/...",breedte,hoogte
// Video's zijn in de share-data niet betrouwbaar van foto's te onderscheiden
// en verschijnen dus als stilstaand beeld; de albumpagina linkt naar Google
// Photos voor het volledige album.
const itemRegex = /\["(https:\/\/lh3\.googleusercontent\.com\/[A-Za-z0-9\-_/]+)",(\d+),(\d+)/g;

/** Voegt de media-items uit een stuk share-data toe; geeft het aantal nieuwe terug. */
function collectPhotos(text, photos, seen) {
  const before = photos.length;
  for (const [, url, w, h] of text.matchAll(itemRegex)) {
    if (seen.has(url)) continue;
    seen.add(url);
    photos.push({ url, w: Number(w), h: Number(h) });
  }
  return photos.length - before;
}

/**
 * Leest het datablok van het album uit de share-HTML:
 * [null, items, vervolgtoken, albuminfo, …] — albuminfo[21] is het aantal
 * items dat Google zelf voor het album opgeeft.
 */
function readAlbumData(html) {
  const start = html.indexOf("AF_initDataCallback({key: 'ds:1'");
  const dataStart = html.indexOf('data:', start) + 'data:'.length;
  const dataEnd = html.indexOf(', sideChannel:', dataStart);
  if (start < 0 || dataEnd < 0) throw new Error('albumdata niet gevonden — share-paginastructuur gewijzigd?');
  const data = JSON.parse(html.slice(dataStart, dataEnd));
  return { nextToken: data[2], total: data[3]?.[21] };
}

/** Haalt één vervolgpagina op; geeft de ruwe itemdata en het volgende token terug. */
async function fetchNextPage(albumId, authKey, token) {
  const res = await fetch(`${batchUrl}?rpcids=snAcKc&source-path=%2Fshare%2F${albumId}&rt=c`, {
    method: 'POST',
    headers: {
      'User-Agent': userAgent,
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
    },
    body: new URLSearchParams({
      'f.req': JSON.stringify([[['snAcKc', JSON.stringify([albumId, token, null, authKey]), null, 'generic']]]),
    }),
  });
  if (!res.ok) throw new Error(`vervolgpagina: HTTP ${res.status}`);

  // Het antwoord is een reeks regels; de data zit als JSON-string in de wrb.fr-regel.
  const line = (await res.text()).split('\n').find((l) => l.startsWith('[["wrb.fr"'));
  const text = line && JSON.parse(line)[0][2];
  if (typeof text !== 'string') throw new Error('vervolgpagina zonder data — paginering gewijzigd?');
  return { text, nextToken: JSON.parse(text)[2] };
}

/** Haalt één album volledig op: de share-pagina plus alle vervolgpagina's. */
async function scrapeAlbum(album) {
  const res = await fetch(album.share, {
    redirect: 'follow',
    headers: { 'User-Agent': userAgent },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();

  const photos = [];
  const seen = new Set();
  collectPhotos(html, photos, seen);
  if (photos.length === 0) throw new Error('geen foto’s gevonden — share-paginastructuur gewijzigd?');

  // De korte share-link verwijst door naar /share/<album-id>?key=<sleutel>;
  // beide zijn nodig om de vervolgpagina's op te vragen.
  const shareUrl = new URL(res.url);
  const albumId = shareUrl.pathname.split('/').pop();
  const authKey = shareUrl.searchParams.get('key');

  let { nextToken, total } = readAlbumData(html);
  for (let page = 1; nextToken; page++) {
    if (page > maxPages) throw new Error(`meer dan ${maxPages} vervolgpagina’s — paginering gewijzigd?`);
    const next = await fetchNextPage(albumId, authKey, nextToken);
    if (collectPhotos(next.text, photos, seen) === 0) {
      throw new Error('vervolgpagina zonder nieuwe foto’s — paginering gewijzigd?');
    }
    nextToken = next.nextToken;
  }

  // Albumcover: og:image (de gekozen cover in Google Photos), zonder maatsuffix.
  const og = html.match(/property="og:image" content="(https:\/\/lh3\.googleusercontent\.com\/[^"=]+)/);
  const cover = og?.[1] ?? photos[0].url;

  const titleGp = html.match(/<title>([^<]*?) - Google Photos<\/title>/)?.[1];
  return { cover, titleGp, total, photos };
}

/** Aantal items dat Google voor het album telt maar dat niet in de data zit. */
function shortfall(data) {
  return data ? (data.total ?? data.photos.length) - data.photos.length : 0;
}

const result = {};
let errors = 0;
let warnings = 0;

for (const album of albums) {
  try {
    const data = await scrapeAlbum(album);
    result[album.slug] = data;
    const count = `${data.photos.length} foto's`;
    if (typeof data.total !== 'number') {
      // Zonder Google's eigen telling valt niet na te gaan of het album volledig is.
      warnings++;
      console.error(`::warning::${album.slug}: ${count}, maar Google's telling is onleesbaar — share-paginastructuur gewijzigd?`);
    } else if (shortfall(data) > shortfall(previous[album.slug])) {
      // ::warning:: maakt er in GitHub Actions een annotatie van; lokaal is het gewoon een regel tekst.
      warnings++;
      console.error(`::warning::${album.slug}: ${count} opgehaald, Google Photos telt er ${data.total} — album mogelijk onvolledig`);
    } else {
      const known = shortfall(data) > 0 ? `, Google telt er ${data.total} — gekend verschil` : '';
      console.log(`ok    ${album.slug}: ${count}${known} (GP: "${data.titleGp ?? '?'}")`);
    }
  } catch (err) {
    errors++;
    if (previous[album.slug]) {
      result[album.slug] = previous[album.slug];
      console.error(`FOUT  ${album.slug}: ${err.message} — vorige data behouden (${previous[album.slug].photos.length} foto's)`);
    } else {
      console.error(`FOUT  ${album.slug}: ${err.message} — nog geen data, album verschijnt niet op de site`);
    }
  }
}

writeFileSync(outputPath, JSON.stringify(result, null, 1) + '\n');
console.log(
  `\nmedia.json geschreven: ${Object.keys(result).length} album(s), ${errors} fout(en), ${warnings} waarschuwing(en)`,
);
process.exit(errors > 0 || warnings > 0 ? 1 : 0);
