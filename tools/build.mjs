/**
 * Build do módulo: roda os geradores (src/aventuras/<ato>/<aventura>/gerador.js) num Foundry simulado com o sistema
 * Tormenta20 real (modelo de dados e compêndios), captura o que eles criam e grava:
 *   - src/packs/<pack>/*.json  fontes dos compêndios, um por aventura e tipo (formato do foundryvtt-cli)
 *   - module.json              com a lista de compêndios, as pastas da aba de Compêndios (ato › aventura)
 *                              e, em flags, as pastas que o Puxar cria no mundo
 *   - build/relatorio.md       o que foi ligado ao sistema e qualquer aviso
 * Depois, "npm run pack" compila as fontes em packs/ (LevelDB), que é o que o Foundry lê.
 *
 * Uso: node tools/build.mjs [--sem-pack]
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { criarMundo } from "./sim/mundo.mjs";
import { ATOS, PACKS, MODULO, arquivoGerador, arquivoDoAto, nomePack } from "./conteudo.mjs";
import { assinatura, comTokenPadrao } from "../scripts/assinatura.mjs";
import { ligarAoSistema, indiceSistema } from "./ligar-sistema.mjs";
import { RAIZ, FONTE_PACKS, HISTORICO } from "./caminhos.mjs";
import { deepClone } from "./sim/utils.mjs";

const COLECAO = { Actor: "actors", Item: "items", JournalEntry: "journal", RollTable: "tables", Macro: "macros", Folder: "folders" };
const EMBUTIDOS = { Actor: { items: "Item", effects: "ActiveEffect" }, Item: { effects: "ActiveEffect" }, JournalEntry: { pages: "JournalEntryPage" }, RollTable: { results: "TableResult" } };

const lerGerador = (nome) => fs.readFileSync(arquivoGerador(nome), "utf8");

/* ------------------------------------------------------------------------ */
/* 1. Captura                                                                */
/* ------------------------------------------------------------------------ */

export async function capturarAto(ato, { semente } = {}) {
	const mundo = await criarMundo({ semente: semente ?? ato.id });
	try {
		// de qual aventura é cada pasta de cima (tipo|nome): a do gerador que a criou
		const pastaDe = new Map();
		const deCima = () => mundo.colecoes.Folder.contents.filter((f) => !(f.folder?.id ?? f.folder));
		for (const g of ato.geradores) {
			const antes = new Set(deCima().map((f) => f.id));
			await mundo.executar(lerGerador(g), { nome: g });
			for (const f of deCima()) if (!antes.has(f.id) && !pastaDe.has(`${f.type}|${f.name}`)) pastaDe.set(`${f.type}|${f.name}`, g);
		}
		const problemas = [
			...mundo.erros.map((e) => `${e.origem}: ${e.erro?.message ?? e.erro}`),
			...mundo.notificacoes.filter((n) => n.tipo === "error").map((n) => `${n.origem}: notificação de erro: ${n.msg}`),
			...mundo.relatorio.filter((r) => r.tipo === "erro").map((r) => `${r.origem}: ${r.documento} ${r.caminho}: ${r.mensagem}`)
		];
		if (problemas.length) throw new Error(`Geradores do ${ato.rotulo} falharam:\n  ${problemas.join("\n  ")}`);
		const docs = {};
		for (const tipo of Object.keys(COLECAO)) {
			docs[tipo] = mundo.colecoes[tipo].contents.map((d) => d.toObject());
		}
		for (const a of docs.Actor) padronizarToken(a);
		for (const [i, m] of (ato.macros ?? []).entries()) {
			docs.Macro.push({
				_id: `${i + 1}x`,
				name: m.nome,
				type: "script",
				img: m.img,
				scope: "global",
				command: m.comando ?? fs.readFileSync(arquivoDoAto(ato, m.arquivo), "utf8"),
				folder: null,
				flags: { world: { fdt: "fdtcampanha", fdtRole: m.role } }
			});
		}
		return { docs, pastaDe, relatorio: mundo.relatorio.filter((r) => r.tipo !== "erro"), mundo };
	} finally {
		mundo.encerrar();
	}
}

/**
 * Aventura de cada documento: a do gerador que criou a pasta de cima dele. Documento sem pasta só pode ser macro
 * avulsa do ato (vai para a aventura sem gerador, "ferramentas").
 * @returns {Map<string, object>} _id → aventura
 */
export function aventuraDosDocs(ato, docs, pastaDe) {
	const pastas = new Map((docs.Folder ?? []).map((f) => [f._id, f]));
	const avulsa = ato.aventuras.find((a) => a.semGerador);
	const out = new Map();
	for (const p of PACKS) {
		for (const d of docs[p.documento] ?? []) {
			let f = pastas.get(d.folder);
			while (f && pastas.get(f.folder)) f = pastas.get(f.folder);
			const g = f ? pastaDe.get(`${f.type}|${f.name}`) : null;
			const a = g ? ato.aventuras.find((x) => x.id === g) : !d.folder ? avulsa : null;
			if (!a) throw new Error(`${ato.rotulo}: não sei de que aventura é ${p.documento} "${d.name}" (pasta ${f?.name ?? d.folder ?? "nenhuma"})`);
			out.set(d._id, a);
		}
	}
	return out;
}

/** Token padrão (scripts/assinatura.mjs) em toda ameaça/NPC, para valer a todos os geradores. */
export function padronizarToken(actor) {
	if (actor.type === "npc") actor.prototypeToken = comTokenPadrao(actor.prototypeToken);
	return actor;
}

/* ------------------------------------------------------------------------ */
/* 2. IDs estáveis                                                           */
/* ------------------------------------------------------------------------ */

const BASE62 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
function idEstavel(chave) {
	const h = crypto.createHash("sha256").update(chave).digest();
	let id = "";
	for (let i = 0; i < 16; i++) id += BASE62[h[i] % 62];
	return id;
}

/**
 * Troca os IDs aleatórios por IDs derivados de (marca, tipo, nome, ocorrência). Assim, gerar de
 * novo dá os mesmos IDs, e reimportar o módulo não quebra tokens já colocados em cenas.
 */
export function estabilizarIds(docs) {
	const mapa = new Map();
	const contagem = new Map();
	const novoId = (chave) => {
		const n = contagem.get(chave) ?? 0;
		contagem.set(chave, n + 1);
		return idEstavel(`${chave}#${n}`);
	};
	const visitar = (doc, tipo, prefixo) => {
		const marca = doc.flags?.world?.fdt ?? "sem-marca";
		const chave = prefixo ? `${prefixo}|${tipo}|${doc.name}` : `${MODULO}|${marca}|${tipo}${doc.type && tipo === "Folder" ? `:${doc.type}` : ""}|${doc.name}`;
		const id = novoId(chave);
		if (doc._id) mapa.set(doc._id, id);
		for (const [campo, sub] of Object.entries(EMBUTIDOS[tipo] ?? {})) for (const e of doc[campo] ?? []) visitar(e, sub, id);
	};
	for (const tipo of ["Folder", "Actor", "Item", "JournalEntry", "RollTable", "Macro"]) for (const d of docs[tipo] ?? []) visitar(d, tipo, null);
	let json = JSON.stringify(docs);
	// UUIDs de compêndios do sistema ficam intactos: um item clonado de uma ameaça do sistema
	// carrega o mesmo ID do original, e trocar o ID dentro do link quebraria a referência.
	const protegidos = [];
	json = json.replace(/Compendium\.tormenta20\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9]+)+/g, (m) => `\u0000${protegidos.push(m) - 1}\u0000`);
	// IDs do Foundry são 16 caracteres alfanuméricos; troca só ocorrências isoladas.
	json = json.replace(/(?<![A-Za-z0-9])[A-Za-z0-9]{16}(?![A-Za-z0-9])/g, (m) => mapa.get(m) ?? m);
	json = json.replace(/\u0000(\d+)\u0000/g, (_, i) => protegidos[Number(i)]);
	// IDs temporários das macros avulsas
	json = json.replace(/"_id":"(\d+x)"/g, (_, t) => `"_id":"${mapa.get(t) ?? idEstavel(t)}"`);
	return JSON.parse(json);
}

/* ------------------------------------------------------------------------ */
/* 3. Escrita das fontes                                                     */
/* ------------------------------------------------------------------------ */

const STATS = (versaoSistema, origem) => ({
	coreVersion: "14.366",
	systemId: "tormenta20",
	systemVersion: versaoSistema,
	createdTime: null,
	modifiedTime: null,
	lastModifiedBy: null,
	compendiumSource: origem ?? null,
	duplicateSource: null,
	exportSource: null
});

function comChaves(doc, tipo, colecaoPai, idsPai, versao) {
	const out = deepClone(doc);
	const colecao = colecaoPai ?? COLECAO[tipo];
	const ids = [...idsPai, out._id];
	out._key = `!${colecao}!${ids.join(".")}`;
	out._stats = STATS(versao, doc._stats?.compendiumSource);
	for (const [campo, sub] of Object.entries(EMBUTIDOS[tipo] ?? {})) {
		out[campo] = (out[campo] ?? []).map((e) => comChaves(e, sub, `${colecao}.${campo}`, ids, versao));
	}
	return out;
}

const slug = (s) =>
	String(s)
		.normalize("NFD")
		.replace(/[̀-ͯ]/g, "")
		.replace(/[^A-Za-z0-9]+/g, "_")
		.replace(/^_|_$/g, "")
		.slice(0, 60) || "doc";

/** Assinaturas de todas as versões publicadas, por ID (src/historico.json, semeado por tools/historico.mjs). */
export function lerHistorico() {
	return fs.existsSync(HISTORICO) ? JSON.parse(fs.readFileSync(HISTORICO, "utf8")) : {};
}

/** Troca os links para documentos do módulo (`Actor.X`) pelo endereço no compêndio, para funcionarem no compêndio. */
export function linksParaCompendio(doc, packDe) {
	const re = /(?<![.\w])(Actor|Item|JournalEntry|RollTable|Macro)\.([A-Za-z0-9]{16})/g;
	const trocar = (s) => s.replace(re, (m, tipo, id) => (packDe.has(id) ? `Compendium.${MODULO}.${packDe.get(id)}.${tipo}.${id}` : m));
	const visitar = (o) => {
		if (Array.isArray(o)) return o.map(visitar);
		if (!o || typeof o !== "object") return o;
		const out = {};
		// o comando das macros e a origem dos efeitos ficam: o código procura no mundo
		for (const [k, v] of Object.entries(o)) out[k] = typeof v === "string" && k !== "command" && k !== "origin" ? trocar(v) : visitar(v);
		return out;
	};
	return visitar(doc);
}

/**
 * Monta os compêndios: um por aventura e tipo, sem pastas dentro (como as revistas do Duelo de Dragões).
 * As pastas que o Puxar cria no mundo (Ato › aventura, com os mesmos IDs de sempre) vão em `pastas` de cada
 * compêndio; cada documento leva em flags.<módulo>: o ato, a aventura, a pasta do mundo, os compêndios onde já
 * esteve (para redirecionar UUIDs antigos) e as assinaturas de todas as versões publicadas (a última é a atual).
 * @param {{ato: object, docs: object, aventuraDe: Map<string, object>}[]} porAto
 */
export function montarPacks(porAto, historico = {}) {
	const packDe = new Map();
	for (const { ato, docs, aventuraDe } of porAto) {
		for (const p of PACKS) for (const d of (docs[p.documento] ?? []).filter(p.filtro ?? (() => true))) packDe.set(d._id, nomePack(ato, aventuraDe.get(d._id), p.nome));
	}
	const novoHistorico = structuredClone(historico);
	const packs = [];
	for (const [i, { ato, docs: doAto, aventuraDe }] of porAto.entries()) {
		for (const aventura of ato.aventuras) {
			for (const p of PACKS) {
				const lista = (doAto[p.documento] ?? []).filter(p.filtro ?? (() => true)).filter((d) => aventuraDe.get(d._id) === aventura);
				if (!lista.length) continue;
				// pasta do ato no mundo: o mesmo ID de quando os compêndios eram por tipo
				const raiz = { _id: idEstavel(`${MODULO}|pasta|${p.nome}|${ato.id}`), name: ato.rotulo, type: p.documento, folder: null, sorting: "a", sort: (i + 1) * 100000, color: ato.cor, description: "", flags: { [MODULO]: { ato: ato.id } } };
				// a mesma pasta de aventura pode estar em Poderes e em Itens: a de Poderes ganha outro ID
				const idPasta = (id) => (p.nome === "poderes" ? idEstavel(`${MODULO}|poderes|${id}`) : id);
				const fontes = (doAto.Folder ?? []).filter((f) => f.type === p.documento);
				const usadas = new Set(lista.map((d) => d.folder).filter(Boolean));
				for (const f of fontes) if (usadas.has(f._id)) for (let pai = fontes.find((x) => x._id === f.folder); pai; pai = fontes.find((x) => x._id === pai.folder)) usadas.add(pai._id);
				const pastas = [raiz];
				for (const f of fontes.filter((x) => usadas.has(x._id))) {
					const { _stats, ...dados } = deepClone(f);
					pastas.push({ ...dados, color: ato.cor, _id: idPasta(f._id), folder: f.folder ? idPasta(f.folder) : raiz._id, flags: { ...(dados.flags ?? {}), [MODULO]: { ato: ato.id } } });
				}
				const nome = nomePack(ato, aventura, p.nome);
				const out = [];
				for (const d of lista) {
					const o = linksParaCompendio(deepClone(d), packDe);
					o.folder = null;
					const atual = assinatura(o, p.documento);
					const todas = [...(historico[d._id] ?? []).filter((x) => x !== atual), atual];
					novoHistorico[d._id] = todas;
					o.flags = {
						...(o.flags ?? {}),
						[MODULO]: { ato: ato.id, aventura: aventura.id, pasta: d.folder ? idPasta(d.folder) : raiz._id, antigos: [`${ato.id}-${p.antigo}`, p.nome], assinatura: atual, assinaturas: todas }
					};
					out.push(o);
				}
				packs.push({ ...p, tipo: p.nome, nome, rotulo: `${rotuloCurto(aventura)} · ${p.rotulo}`, ato, aventura, pastas, docs: out });
			}
		}
	}
	return { packs, historico: novoHistorico };
}

/** Prefixo do rótulo dos compêndios: "Av3", "Mini 1", "Templo do Vácuo"... (o que vem antes do primeiro " · "). */
const rotuloCurto = (aventura) => aventura.rotulo.split(" · ")[0];

export function escreverFontes(packs, versaoSistema) {
	const saida = [];
	for (const dir of fs.existsSync(FONTE_PACKS) ? fs.readdirSync(FONTE_PACKS) : []) fs.rmSync(path.join(FONTE_PACKS, dir), { recursive: true, force: true });
	for (const p of packs) {
		const dir = path.join(FONTE_PACKS, p.nome);
		fs.mkdirSync(dir, { recursive: true });
		for (const d of p.docs) {
			const out = comChaves(d, p.documento, null, [], versaoSistema);
			fs.writeFileSync(path.join(dir, `${p.documento}_${slug(d.name)}_${d._id}.json`), `${JSON.stringify(out, null, 2)}\n`);
		}
		saida.push({ nome: p.nome, tipo: p.documento, rotulo: p.rotulo, documentos: p.docs.length, ato: p.ato, aventura: p.aventura, pastas: p.pastas });
	}
	return saida;
}

/* ------------------------------------------------------------------------ */
/* 4. module.json                                                            */
/* ------------------------------------------------------------------------ */

/**
 * Pastas da aba de Compêndios, como no Duelo de Dragões: o ato (o "patamar") e, dentro, uma pasta por aventura
 * com os compêndios dela. Ex.: T20 Giria - Fim dos Tempos (Campanha) › Ato 1 · Colinas Centrais › Av3 · Cultistas
 * Puristas › Av3 · Ameaças e NPCs.
 */
export function pastasDosCompendios(packs) {
	return ATOS.map((ato) => ({
		name: ato.rotuloCompendio ?? ato.rotulo,
		sorting: "m",
		color: ato.cor,
		packs: [],
		folders: ato.aventuras
			.map((a) => ({ name: a.rotulo, sorting: "m", color: ato.cor, packs: packs.filter((p) => p.ato.id === ato.id && p.aventura.id === a.id).map((p) => p.nome) }))
			.filter((f) => f.packs.length)
	})).filter((f) => f.folders.length);
}

export function escreverManifesto(packs) {
	const pkg = JSON.parse(fs.readFileSync(path.join(RAIZ, "package.json"), "utf8"));
	const versao = pkg.version;
	const repo = "https://github.com/CaueCunha/t20-giria-fim-dos-tempos-campanha";
	const manifesto = {
		id: MODULO,
		title: "T20 Giria - Fim dos Tempos (Campanha)",
		description:
			"<p>Conteúdo da campanha <b>Fim dos Tempos</b> para o sistema Tormenta20: ameaças, poderes, itens, diários, tabelas e macros do Ato 1 (Colinas Centrais) e do Ato 2 (Valkaria), além das regras de grupo. Nada é importado sozinho: puxe dos compêndios o que precisar. A macro <i>FdT · Atualizar do compêndio</i> traz as melhorias de versões novas só para o que você não editou.</p>",
		version: versao,
		compatibility: { minimum: "14", verified: "14" },
		authors: [{ name: "Cauê", url: "https://github.com/CaueCunha" }],
		relationships: { systems: [{ id: "tormenta20", type: "system", compatibility: { minimum: "1.6.0" } }] },
		esmodules: ["scripts/main.mjs"],
		socket: true,
		styles: ["styles/fdt.css"],
		languages: [{ lang: "pt-BR", name: "Português (Brasil)", path: "lang/pt-BR.json" }],
		packs: packs.map((p) => ({
			name: p.nome,
			label: p.rotulo,
			path: `packs/${p.nome}`,
			type: p.tipo,
			system: "tormenta20",
			ownership: { PLAYER: "NONE", ASSISTANT: "OWNER" }
		})),
		packFolders: [{ name: "T20 Giria - Fim dos Tempos (Campanha)", sorting: "m", color: "#6b2f2f", packs: [], folders: pastasDosCompendios(packs) }],
		flags: {
			[MODULO]: {
				atos: Object.fromEntries(ATOS.map((a) => [a.id, { rotulo: a.rotulo }]))
			}
		},
		url: repo,
		manifest: `${repo}/releases/latest/download/module.json`,
		download: `${repo}/releases/download/v${versao}/module.zip`,
		readme: `${repo}#readme`,
		bugs: `${repo}/issues`
	};
	// Compacto: o The Forge recusa manifestos grandes ("Size is too large"); por isso as pastas de cada compêndio
	// ficam em scripts/pacotes.mjs, e não em flags do module.json.
	fs.writeFileSync(path.join(RAIZ, "module.json"), `${JSON.stringify(manifesto)}\n`);
	// Para o Puxar: de que ato e aventura é cada compêndio e as pastas que ele cria no mundo.
	const info = Object.fromEntries(packs.map((p) => [p.nome, { ato: p.ato.id, aventura: p.aventura.id, rotulo: p.aventura.rotulo, pastas: p.pastas }]));
	fs.writeFileSync(path.join(RAIZ, "scripts", "pacotes.mjs"), `// Gerado por tools/build.mjs: não edite à mão.\nexport default ${JSON.stringify(info)};\n`);
	return manifesto;
}

/* ------------------------------------------------------------------------ */
/* main                                                                       */
/* ------------------------------------------------------------------------ */

async function main() {
	const linhas = ["# Relatório do build", ""];
	const porAto = [];
	let indice = null;
	let versaoSistema = "1.6.4";
	for (const ato of ATOS) {
		console.log(`» ${ato.rotulo}: ${ato.geradores.length} gerador(es)`);
		const { docs, pastaDe, relatorio, mundo } = await capturarAto(ato);
		versaoSistema = mundo.sistema.versao;
		indice ??= indiceSistema(mundo.sistema.packs);
		const semMarca = Object.entries(docs).flatMap(([t, l]) => l.filter((d) => !d.flags?.world?.fdt).map((d) => `${t} "${d.name}"`));
		if (semMarca.length) throw new Error(`Documentos sem a marca flags.world.fdt: ${semMarca.join(", ")}`);
		const ligacoes = ligarAoSistema(docs, indice, ato.id);
		const estaveis = estabilizarIds(docs);
		porAto.push({ ato, docs: estaveis, aventuraDe: aventuraDosDocs(ato, estaveis, pastaDe) });
		linhas.push(`## ${ato.rotulo}`, "");
		for (const p of PACKS) {
			const n = (docs[p.documento] ?? []).filter(p.filtro ?? (() => true)).length;
			if (n) linhas.push(`- ${p.rotulo}: ${n} documento(s)`);
		}
		linhas.push("", `### Ligações com o sistema (${ligacoes.length})`, "", "| Dono | Item | Tipo | O que foi feito |", "|---|---|---|---|");
		for (const l of ligacoes) linhas.push(`| ${l.dono} | ${l.item} | ${l.tipo} | ${l.acao} |`);
		const avisos = relatorio.filter((r) => r.tipo !== "descartado");
		const descartes = relatorio.filter((r) => r.tipo === "descartado");
		linhas.push("", `### Avisos do Foundry simulado (${avisos.length + descartes.length})`, "");
		for (const r of [...descartes, ...avisos]) linhas.push(`- ${r.tipo}: ${r.origem} · ${r.documento} · \`${r.caminho}\` · ${r.mensagem}`);
		linhas.push("");
		console.log(`  ${ligacoes.length} ligações · ${descartes.length} descartes · ${avisos.length} avisos`);
	}
	const { packs, historico } = montarPacks(porAto, lerHistorico());
	const escritos = escreverFontes(packs, versaoSistema);
	fs.writeFileSync(HISTORICO, `${JSON.stringify(Object.fromEntries(Object.entries(historico).sort(([a], [b]) => a.localeCompare(b))), null, "\t")}\n`);
	linhas.push("## Compêndios", "");
	for (const p of escritos) linhas.push(`- \`${p.nome}\` (${p.rotulo}): ${p.documentos} documento(s)`);
	linhas.push("");
	const m = escreverManifesto(escritos);
	fs.mkdirSync(path.join(RAIZ, "build"), { recursive: true });
	fs.writeFileSync(path.join(RAIZ, "build", "relatorio.md"), `${linhas.join("\n")}\n`);
	console.log(`module.json ${m.version}: ${escritos.map((p) => `${p.nome}(${p.documentos})`).join(" ")}. Relatório em build/relatorio.md`);
	if (!process.argv.includes("--sem-pack")) {
		const { compilar } = await import("./pack.mjs");
		await compilar();
	}
}

if (import.meta.url === `file://${process.argv[1]}`) {
	main().catch((err) => {
		console.error(err);
		process.exit(1);
	});
}
