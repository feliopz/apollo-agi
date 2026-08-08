/**
 * Geração do "Detalhes" de uma permissão de edição: um PDF com o diff colorido
 * estilo GitHub (linhas + em verde, - em vermelho, cabeçalhos de hunk em azul).
 *
 * A permissão de `edit` do OpenCode já entrega um diff unificado em
 * req.metadata.diff — usamos ele direto.
 */
import PDFDocument from "pdfkit";

/**
 * Classifica o tipo de mudança a partir do diff unificado.
 * @returns {"create"|"delete"|"modify"|"unknown"}
 */
export function classifyChange(diff) {
  if (!diff) return "unknown";
  const lines = diff.split("\n");
  let added = 0;
  let removed = 0;
  let hasContext = false;
  for (const l of lines) {
    if (/^\+\+\+|^---|^Index:|^=====|^@@/.test(l)) continue;
    if (l.startsWith("+")) added++;
    else if (l.startsWith("-")) removed++;
    else if (l.trim() && !l.startsWith("\\")) hasContext = true;
  }
  if (added > 0 && removed === 0 && !hasContext) return "create";
  if (removed > 0 && added === 0 && !hasContext) return "delete";
  if (added > 0 || removed > 0) return "modify";
  return "unknown";
}

/**
 * É uma deleção total do arquivo? (diff só remove, sem adicionar)
 */
export function isDeleteOnly(diff) {
  return classifyChange(diff) === "delete";
}

/**
 * Gera um PDF (Buffer) com o diff colorido.
 * @param {{ filepath:string, diff:string, action?:string }} info
 * @returns {Promise<Buffer>}
 */
export function diffToPdf({ filepath, diff, action = "Edição de arquivo" }) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: "A4", margin: 40 });
      const chunks = [];
      doc.on("data", (c) => chunks.push(c));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.on("error", reject);

      // Cabeçalho
      doc.font("Helvetica-Bold").fontSize(16).fillColor("#111111").text("Apollo · Detalhes da alteração");
      doc.moveDown(0.3);
      doc.font("Helvetica").fontSize(10).fillColor("#555555").text(`Ação: ${action}`);
      doc.font("Helvetica").fontSize(10).fillColor("#555555").text(`Arquivo: ${filepath || "(desconhecido)"}`);
      const kind = classifyChange(diff);
      const kindLabel =
        kind === "create"
          ? "Arquivo NOVO"
          : kind === "delete"
            ? "Arquivo DELETADO"
            : kind === "modify"
              ? "Arquivo MODIFICADO"
              : "Alteração";
      doc.font("Helvetica-Bold").fontSize(10).fillColor("#1a73e8").text(`Tipo: ${kindLabel}`);
      doc.moveDown(0.5);

      // Linha separadora
      doc
        .strokeColor("#dddddd")
        .lineWidth(1)
        .moveTo(doc.x, doc.y)
        .lineTo(doc.page.width - doc.page.margins.right, doc.y)
        .stroke();
      doc.moveDown(0.5);

      // Corpo do diff (monoespaçado, colorido por tipo de linha)
      doc.font("Courier").fontSize(9);
      const lines = String(diff || "(sem diff)").split("\n");
      for (const raw of lines) {
        const line = raw.replace(/\t/g, "  ");
        let color = "#24292e"; // contexto
        let bg = null;
        if (/^@@/.test(line)) color = "#6f42c1"; // hunk header roxo
        else if (/^\+\+\+|^---|^Index:|^====/.test(line)) color = "#6a737d"; // meta cinza
        else if (line.startsWith("+")) {
          color = "#22863a"; // verde
          bg = "#e6ffed";
        } else if (line.startsWith("-")) {
          color = "#b31d28"; // vermelho
          bg = "#ffeef0";
        } else if (line.startsWith("\\")) color = "#6a737d";

        const textOpts = { width: doc.page.width - doc.page.margins.left - doc.page.margins.right };
        if (bg) {
          const h = doc.heightOfString(line || " ", textOpts);
          doc
            .rect(doc.page.margins.left, doc.y - 1, textOpts.width, h + 2)
            .fillColor(bg)
            .fill();
        }
        doc.fillColor(color).text(line || " ", doc.page.margins.left, doc.y, textOpts);
      }

      doc.end();
    } catch (e) {
      reject(e);
    }
  });
}

export default { classifyChange, isDeleteOnly, diffToPdf };
