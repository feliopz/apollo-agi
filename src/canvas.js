/**
 * canvas.js — operações em arquivos .canvas do Obsidian (JSON Canvas spec).
 *
 * O vault é acessado via VAULT_PATH (montado como /vault no container).
 * Spec: https://jsoncanvas.org/spec/1.0/
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

import config from "./config.js";

const VAULT = config.vault.path;

// Garante que o caminho sempre cai dentro do vault.
function safePath(rel) {
  const abs = path.resolve(VAULT, rel);
  if (!abs.startsWith(VAULT)) throw new Error("Caminho fora do vault.");
  return abs;
}

function readCanvas(absPath) {
  try {
    return JSON.parse(fs.readFileSync(absPath, "utf8"));
  } catch {
    return { nodes: [], edges: [] };
  }
}

function writeCanvas(absPath, data) {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, JSON.stringify(data, null, 2), "utf8");
}

/** Lista todos os .canvas do vault. */
export function listCanvases() {
  const result = [];
  function walk(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { walk(full); continue; }
      if (e.name.endsWith(".canvas")) {
        result.push({
          path: path.relative(VAULT, full).replace(/\\/g, "/"),
          name: e.name.replace(/\.canvas$/, ""),
        });
      }
    }
  }
  walk(VAULT);
  return result;
}

/** Lê um canvas e retorna seus nodes e edges. */
export function readCanvasFile(canvasPath) {
  const abs = safePath(canvasPath);
  const data = readCanvas(abs);
  return {
    path: canvasPath,
    nodeCount: (data.nodes || []).length,
    edgeCount: (data.edges || []).length,
    nodes: data.nodes || [],
    edges: data.edges || [],
  };
}

/**
 * Cria um canvas novo (vazio) ou com um nó central opcional.
 * @param {string} canvasPath  ex: "mapas/fulvo.canvas"
 * @param {string} [title]     Texto do nó central (opcional)
 */
export function createCanvas(canvasPath, title) {
  const abs = safePath(canvasPath.endsWith(".canvas") ? canvasPath : `${canvasPath}.canvas`);
  const finalPath = path.relative(VAULT, abs).replace(/\\/g, "/");

  const data = { nodes: [], edges: [] };
  if (title) {
    data.nodes.push({
      id: randomUUID().slice(0, 8),
      type: "text",
      text: `# ${title}`,
      x: 0, y: 0, width: 300, height: 80,
      color: "1",
    });
  }
  writeCanvas(abs, data);
  return { created: true, path: finalPath, nodeCount: data.nodes.length };
}

/**
 * Adiciona um nó ao canvas.
 * @param {string} canvasPath
 * @param {{ type: "text"|"file"|"link"|"group", content: string, x?: number, y?: number, width?: number, height?: number, color?: string }} node
 * @returns {{ nodeId: string }}
 */
export function addCanvasNode(canvasPath, { type, content, x, y, width, height, color } = {}) {
  const abs = safePath(canvasPath.endsWith(".canvas") ? canvasPath : `${canvasPath}.canvas`);
  const data = readCanvas(abs);
  data.nodes = data.nodes || [];
  data.edges = data.edges || [];

  // Auto-posicionar: distribui em cascata se x/y não informado.
  const autoX = x ?? (data.nodes.length % 4) * 350 - 525;
  const autoY = y ?? Math.floor(data.nodes.length / 4) * 250 - 125;

  const nodeId = randomUUID().slice(0, 8);
  const base = {
    id: nodeId,
    x: autoX,
    y: autoY,
    width: width ?? 250,
    height: height ?? 120,
  };
  if (color) base.color = String(color);

  let node;
  switch ((type || "text").toLowerCase()) {
    case "file":
      node = { ...base, type: "file", file: content };
      break;
    case "link":
      node = { ...base, type: "link", url: content };
      break;
    case "group":
      node = { ...base, type: "group", label: content };
      break;
    default:
      node = { ...base, type: "text", text: content };
  }

  data.nodes.push(node);
  writeCanvas(abs, data);
  return { nodeId, path: canvasPath };
}

/**
 * Adiciona uma aresta (conexão) entre dois nós.
 * @param {string} canvasPath
 * @param {string} fromNode  ID do nó de origem
 * @param {string} toNode    ID do nó de destino
 * @param {string} [label]   Rótulo opcional da aresta
 */
export function addCanvasEdge(canvasPath, fromNode, toNode, label) {
  const abs = safePath(canvasPath.endsWith(".canvas") ? canvasPath : `${canvasPath}.canvas`);
  const data = readCanvas(abs);
  data.edges = data.edges || [];

  const edgeId = randomUUID().slice(0, 8);
  const edge = { id: edgeId, fromNode, toNode };
  if (label) edge.label = label;
  data.edges.push(edge);
  writeCanvas(abs, data);
  return { edgeId, path: canvasPath };
}

/**
 * Cria um mapa mental completo de uma vez só a partir de uma estrutura.
 * @param {string} canvasPath
 * @param {{ title: string, branches: Array<{ label: string, children?: string[] }> }} mindmap
 */
export function createMindMap(canvasPath, { title, branches = [] }) {
  const abs = safePath(canvasPath.endsWith(".canvas") ? canvasPath : `${canvasPath}.canvas`);
  const finalPath = path.relative(VAULT, abs).replace(/\\/g, "/");

  const data = { nodes: [], edges: [] };
  const mk = (id, type, content, x, y, w, h, color) => {
    const n = { id, type, x, y, width: w, height: h };
    if (color) n.color = color;
    if (type === "text") n.text = content;
    else if (type === "file") n.file = content;
    data.nodes.push(n);
  };

  // Nó central
  const centerId = "c0";
  mk(centerId, "text", `# ${title}`, 0, 0, 320, 80, "1");

  const branchCount = branches.length;
  const R = 420;

  branches.forEach((branch, i) => {
    const angle = (2 * Math.PI * i) / branchCount - Math.PI / 2;
    const bx = Math.round(R * Math.cos(angle)) - 150;
    const by = Math.round(R * Math.sin(angle)) - 40;
    const branchId = `b${i}`;
    const colors = ["2", "3", "4", "5", "6"];
    const col = colors[i % colors.length];

    mk(branchId, "text", `## ${branch.label}`, bx, by, 260, 60, col);
    data.edges.push({ id: `e_c_${i}`, fromNode: centerId, toNode: branchId });

    (branch.children || []).forEach((child, j) => {
      const childId = `l${i}_${j}`;
      const offset = (j - (branch.children.length - 1) / 2) * 150;
      const dist = R + 340;
      const cx = Math.round(dist * Math.cos(angle) + offset * Math.sin(angle)) - 125;
      const cy = Math.round(dist * Math.sin(angle) - offset * Math.cos(angle)) - 30;
      mk(childId, "text", child, cx, cy, 220, 60);
      data.edges.push({ id: `e_${i}_${j}`, fromNode: branchId, toNode: childId });
    });
  });

  writeCanvas(abs, data);
  return {
    created: true,
    path: finalPath,
    nodeCount: data.nodes.length,
    edgeCount: data.edges.length,
  };
}

export default { listCanvases, readCanvasFile, createCanvas, addCanvasNode, addCanvasEdge, createMindMap };
