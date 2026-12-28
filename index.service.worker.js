// Service worker de Casalu: lo pone tools/publicar.py en lugar del de Godot.
//
// El juego se abre siempre de la copia guardada (tambien sin internet) y, por detras, se mira si hay
// otra version. La nueva se baja entera a un sitio aparte y se comprueba archivo a archivo; solo si
// esta completa pasa a ser la actual. Asi nunca se mezclan dos versiones ni queda una a medias.
// index.version.json (lo escribe publicar.py): {"version": "0.3.0", "files": {"index.pck": "<sha256>"}}
const INFO = 'index.version.json';
const APP = 'Casalu-app-';
const STATE = 'Casalu-estado';
const PAGE = 'index.html';
const FIRST = 'Casalu-primera'; // lo que bajo la pagina la primera vez (primera_carga.js)

const pinned = new Map(); // pagina abierta -> su version
let checking = null;

async function current() {
	const r = await (await caches.open(STATE)).match('actual');
	return r ? r.text() : '';
}

async function sha(buffer) {
	const h = await crypto.subtle.digest('SHA-256', buffer);
	return Array.from(new Uint8Array(h), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Lo que la pagina ya bajo la primera vez, si es de esta version. Espera a que acabe de apartarse. */
async function fromPage(name, want) {
	if (name !== 'index.pck' && name !== 'index.wasm') {
		return null;
	}
	for (let i = 0; i < 20 && await caches.has(FIRST); i++) {
		const hit = await (await caches.open(FIRST)).match(name);
		if (hit) {
			const body = await hit.arrayBuffer();
			return await sha(body) === want ? new Response(body, { headers: { 'Content-Type': hit.headers.get('Content-Type') || '' } }) : null;
		}
		await new Promise((done) => setTimeout(done, 500));
	}
	return null;
}

/** Baja lo que falte de la version publicada. Devuelve true si hay una nueva lista. */
async function update() {
	const info = await (await fetch(INFO, { cache: 'no-store' })).json();
	const old = await current();
	if (info.version === old) {
		return false;
	}
	const next = await caches.open(APP + info.version);
	const before = old ? await caches.open(APP + old) : null;
	const known = before ? await before.match(INFO) : null;
	const had = known ? (await known.json()).files : {};
	for (const name of Object.keys(info.files)) {
		if (await next.match(name)) {
			continue; // de un intento anterior, ya comprobado
		}
		if (had[name] === info.files[name]) {
			const same = await before.match(name);
			if (same) {
				await next.put(name, same); // no ha cambiado: no se vuelve a bajar
				continue;
			}
		}
		const mine = await fromPage(name, info.files[name]).catch(() => null);
		if (mine) {
			await next.put(name, mine);
			continue;
		}
		const r = await fetch(name, { cache: 'no-cache' });
		const body = await r.arrayBuffer();
		if (!r.ok || await sha(body) !== info.files[name]) {
			throw new Error(name + ' aun no es el de la version ' + info.version);
		}
		await next.put(name, new Response(body, { headers: { 'Content-Type': r.headers.get('Content-Type') || '' } }));
	}
	await next.put(INFO, new Response(JSON.stringify(info)));
	await (await caches.open(STATE)).put('actual', new Response(info.version));
	await caches.delete(FIRST);
	if (old) {
		for (const c of await self.clients.matchAll({ includeUncontrolled: true })) {
			c.postMessage({ casalu: 'nueva', version: info.version });
		}
	}
	return true;
}

function check() {
	if (checking === null) {
		checking = update().catch(() => false).finally(() => {
			checking = null;
		});
	}
	return checking;
}

/** Las versiones que ya no abre nadie. */
async function tidy(keep) {
	for (const key of await caches.keys()) {
		if ((key.startsWith(APP) && key !== APP + keep) || key.startsWith('Casalu-sw-cache-')) {
			await caches.delete(key);
		}
	}
}

async function open(event) {
	const version = await current();
	if (version) {
		const page = await (await caches.open(APP + version)).match(PAGE);
		if (page) {
			pinned.set(event.resultingClientId, version);
			event.waitUntil(tidy(version).then(check));
			return page;
		}
	}
	event.waitUntil(check());
	return fetch(event.request);
}

async function file(event, name) {
	const version = pinned.get(event.clientId) || await current();
	if (version) {
		const hit = await (await caches.open(APP + version)).match(name);
		if (hit) {
			return hit;
		}
	}
	return fetch(event.request);
}

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', (event) => {
	event.waitUntil(self.clients.claim());
	event.waitUntil(current().then(tidy).then(check));
});

self.addEventListener('fetch', (event) => {
	const url = new URL(event.request.url);
	const scope = new URL(self.registration.scope);
	if (event.request.method !== 'GET' || url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) {
		return;
	}
	const name = url.pathname.slice(scope.pathname.length);
	if (event.request.mode === 'navigate') {
		if (name === '' || name === PAGE) {
			event.respondWith(open(event));
		}
	} else if (name.startsWith('index.') && name !== INFO) {
		event.respondWith(file(event, name));
	}
});

self.addEventListener('message', (event) => {
	if (event.data === 'mirar') {
		event.waitUntil(check());
	}
});
