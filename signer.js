// Ajoute le nom de l'acheteur à la fin d'un PDF préparé, sans le relire : quelques millisecondes de calcul
const LARGEURS = [278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584,556,556,556,556,556,556,556,556,556,556,556,556,556,556,556,556,556,556,556,556,556,556,556,556,556,556,556,556,556,556,556,556,556,278,333,556,556,556,556,280,556,333,737,370,556,584,333,737,333,400,584,333,333,333,611,556,278,333,333,365,556,834,834,834,611,722,722,722,722,722,722,1000,722,667,667,667,667,278,278,278,278,722,722,778,778,778,778,778,584,778,722,722,722,722,667,667,611,556,556,556,556,556,556,889,556,556,556,556,556,278,278,278,278,611,611,611,611,611,611,611,584,611,611,611,611,611,556,611,556];

// Les polices standard ne savent pas écrire ɖ, ɔ, ɛ... : on les remplace par la lettre proche
const lisible = s => [...s.replace(/[ɔƆ]/g, 'O').replace(/[ɛƐ]/g, 'E').replace(/[ɖƉ]/g, 'D').replace(/[ƒƑ]/g, 'F').replace(/[ŋŊ]/g, 'N').replace(/[ʋƲ]/g, 'V').replace(/’/g, "'")]
  .map(c => c.charCodeAt(0) < 256 ? c : c.normalize('NFD').replace(/[^\x20-\x7e]/g, '')).join('');
const hex = s => '<' + [...s].map(c => c.charCodeAt(0).toString(16).padStart(2, '0')).join('') + '>';
const largeur = (s, t) => [...s].reduce((w, c) => w + (LARGEURS[c.charCodeAt(0) - 32] ?? 556), 0) * t / 1000;

export function signature(nomAcheteur, info) {
  const nom = lisible(nomAcheteur.toUpperCase());

  // petit nom répété sur toute la page
  const cos = 0.866, sin = 0.5, pasX = largeur(nom, 18) * 0.82 + 170;
  let fond = 'q /G gs 0.04 0.18 0.7 rg BT /F1 18 Tf\n';
  for (let y = 90, rang = 0; y < 1300; y += 230, rang++)
    for (let x = -pasX + (rang % 2) * pasX / 2; x < 900; x += pasX)
      fond += `${cos} ${sin} -${sin} ${cos} ${x.toFixed(1)} ${y} Tm ${hex(nom)} Tj\n`;
  fond += 'ET Q';

  // ligne « Par : NOM », alignée à droite sur l'emplacement préparé
  const t = 'Par : ' + nom, s = Math.min(10, 330 / largeur(t, 1));
  const ligne = `BT /F1 ${s.toFixed(2)} Tf 0.04 0.08 0.28 rg ${(-largeur(t, s)).toFixed(2)} 0 Td ${hex(t)} Tj ET`;

  const objet = (n, contenu) => `${n} 0 obj\n<< /Type /XObject /Subtype /Form /BBox [-400 -100 1100 1500] /Resources << /Font << /F1 ${info.police} 0 R >> /ExtGState << /G << /Type /ExtGState /ca 0.09 >> >> >> /Length ${contenu.length} >>\nstream\n${contenu}\nendstream\nendobj\n`;
  let queue = '\n';
  const places = [[info.nom, fond], [info.par, ligne]].map(([n, c]) => { const p = info.long + queue.length; queue += objet(n, c); return [n, p]; });
  const xref = info.long + queue.length;
  queue += 'xref\n0 1\n0000000000 65535 f \n' + places.sort((a, b) => a[0] - b[0]).map(([n, p]) => `${n} 1\n${String(p).padStart(10, '0')} 00000 n \n`).join('');
  queue += `trailer\n<< /Size ${info.taille} /Root ${info.racine} 0 R /Prev ${info.prev} >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(queue);
}
