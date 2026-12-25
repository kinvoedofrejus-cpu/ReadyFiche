// Prépare un PDF UNE SEULE FOIS : chaque page appelle deux « tampons » communs.
// À la vente, le serveur n'a plus qu'à écrire le nom dans ces deux tampons (voir signer.js).
import { PDFDocument, StandardFonts, rgb, pushGraphicsState, popGraphicsState, concatTransformationMatrix, drawObject } from './pdf-lib.esm.min.js';

export async function preparer(octets, pos) {
  const doc = await PDFDocument.load(octets);
  const police = await doc.embedFont(StandardFonts.HelveticaBold);
  const ctx = doc.context;
  // contenu provisoire : un fichier amputé de sa signature reste marqué comme non autorisé
  const tampon = () => ctx.register(ctx.stream('BT /F1 28 Tf 0.7 0 0 rg 60 400 Td (COPIE NON AUTORISEE - READYFICHE) Tj ET', {
    Type: 'XObject', Subtype: 'Form', BBox: [-400, -100, 1100, 1500], Resources: { Font: { F1: police.ref } } }));
  const nom = tampon(), par = tampon();
  const [r, g, b] = (pos?.c || [255, 255, 255]).map(v => v / 255);
  doc.getPages().forEach((page, n) => {
    const H = page.getHeight();
    const cleNom = page.node.newXObject('RFNom', nom);
    for (const [x0, y0, x1, y1] of pos?.p?.[n] || []) {
      page.drawRectangle({ x: x0 - 4, y: H - y1 - 2, width: x1 - x0 + 8, height: y1 - y0 + 4, color: rgb(r, g, b) });
      const clePar = page.node.newXObject('RFPar', par);
      page.pushOperators(pushGraphicsState(), concatTransformationMatrix(1, 0, 0, 1, x1, H - y1 + 3), drawObject(clePar), popGraphicsState());
    }
    page.pushOperators(pushGraphicsState(), drawObject(cleNom), popGraphicsState());
  });
  const pdf = await doc.save({ useObjectStreams: false });
  const fin = new TextDecoder('latin1').decode(pdf.slice(-200));
  return { pdf, info: {
    nom: nom.objectNumber, par: par.objectNumber, police: police.ref.objectNumber, racine: ctx.trailerInfo.Root.objectNumber,
    taille: ctx.largestObjectNumber + 1, prev: Number(fin.match(/startxref\s+(\d+)/)[1]), long: pdf.length } };
}
