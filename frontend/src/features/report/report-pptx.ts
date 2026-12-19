/** Gera um .pptx mínimo (texto editável) sem biblioteca de apresentação: só o zip do formato Open XML. */
export type PptxSlide = { title: string; lines: string[] };

const xml = (value: string) => value
  .replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const ns = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const type = 'application/vnd.openxmlformats-officedocument';
const rels = (items: Array<[string, string]>) => `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items.map(([kind, target], index) => `<Relationship Id="rId${index + 1}" Type="${rel}/${kind}" Target="${target}"/>`).join('')}</Relationships>`;

const emptyTree = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>';

function textBox(id: number, name: string, y: number, height: number, size: number, bold: boolean, lines: string[]) {
  const paragraphs = lines.map(line => `<a:p><a:pPr><a:spcAft><a:spcPts val="800"/></a:spcAft></a:pPr><a:r><a:rPr lang="pt-BR" sz="${size}" b="${bold ? 1 : 0}" dirty="0"><a:solidFill><a:srgbClr val="182230"/></a:solidFill></a:rPr><a:t>${xml(line)}</a:t></a:r></a:p>`).join('');
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="685800" y="${y}"/><a:ext cx="10820400" cy="${height}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr wrap="square"><a:normAutofit/></a:bodyPr><a:lstStyle/>${paragraphs}</p:txBody></p:sp>`;
}

const slideXml = (slide: PptxSlide) => `${head}<p:sld ${ns}><p:cSld><p:spTree>${emptyTree}${textBox(2, 'Título', 457200, 1143000, 3200, true, [slide.title])}${textBox(3, 'Conteúdo', 1828800, 4572000, 1800, false, slide.lines.length ? slide.lines : [''])}</p:spTree></p:cSld></p:sld>`;

const color = (name: string, value: string) => `<a:${name}><a:srgbClr val="${value}"/></a:${name}>`;
const fill = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
const colors = [['dk1', '182230'], ['lt1', 'FFFFFF'], ['dk2', '263246'], ['lt2', 'F7F8FC'], ['accent1', '5364DD'], ['accent2', '197C5B'], ['accent3', 'D99A2B'], ['accent4', 'BD4C55'], ['accent5', '8B5CC9'], ['accent6', '0F8A91'], ['hlink', '4050C4'], ['folHlink', '8B5CC9']];
const font = '<a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/>';
const theme = `${head}<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Relatorio"><a:themeElements><a:clrScheme name="Relatorio">${colors.map(([name, value]) => color(name, value)).join('')}</a:clrScheme><a:fontScheme name="Relatorio"><a:majorFont>${font}</a:majorFont><a:minorFont>${font}</a:minorFont></a:fontScheme><a:fmtScheme name="Relatorio"><a:fillStyleLst>${fill.repeat(3)}</a:fillStyleLst><a:lnStyleLst>${`<a:ln w="9525">${fill}</a:ln>`.repeat(3)}</a:lnStyleLst><a:effectStyleLst>${'<a:effectStyle><a:effectLst/></a:effectStyle>'.repeat(3)}</a:effectStyleLst><a:bgFillStyleLst>${fill.repeat(3)}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`;

export function pptxParts(slides: PptxSlide[]): Record<string, string> {
  const override = (part: string, kind: string) => `<Override PartName="/${part}" ContentType="${type}.${kind}+xml"/>`;
  const parts: Record<string, string> = {
    '[Content_Types].xml': `${head}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${override('ppt/presentation.xml', 'presentationml.presentation.main')}${override('ppt/slideMasters/slideMaster1.xml', 'presentationml.slideMaster')}${override('ppt/slideLayouts/slideLayout1.xml', 'presentationml.slideLayout')}${override('ppt/theme/theme1.xml', 'theme')}${slides.map((_, index) => override(`ppt/slides/slide${index + 1}.xml`, 'presentationml.slide')).join('')}</Types>`,
    '_rels/.rels': rels([['officeDocument', 'ppt/presentation.xml']]),
    'ppt/presentation.xml': `${head}<p:presentation ${ns}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${slides.map((_, index) => `<p:sldId id="${256 + index}" r:id="rId${index + 3}"/>`).join('')}</p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': rels([['slideMaster', 'slideMasters/slideMaster1.xml'], ['theme', 'theme/theme1.xml'], ...slides.map((_, index): [string, string] => ['slide', `slides/slide${index + 1}.xml`])]),
    'ppt/slideMasters/slideMaster1.xml': `${head}<p:sldMaster ${ns}><p:cSld><p:spTree>${emptyTree}</p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`,
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': rels([['slideLayout', '../slideLayouts/slideLayout1.xml'], ['theme', '../theme/theme1.xml']]),
    'ppt/slideLayouts/slideLayout1.xml': `${head}<p:sldLayout ${ns} type="blank"><p:cSld name="Em branco"><p:spTree>${emptyTree}</p:spTree></p:cSld></p:sldLayout>`,
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': rels([['slideMaster', '../slideMasters/slideMaster1.xml']]),
    'ppt/theme/theme1.xml': theme
  };
  slides.forEach((slide, index) => {
    parts[`ppt/slides/slide${index + 1}.xml`] = slideXml(slide);
    parts[`ppt/slides/_rels/slide${index + 1}.xml.rels`] = rels([['slideLayout', '../slideLayouts/slideLayout1.xml']]);
  });
  return parts;
}

export async function buildPptx(slides: PptxSlide[]): Promise<Blob> {
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  for (const [path, content] of Object.entries(pptxParts(slides))) zip.file(path, content);
  return zip.generateAsync({ type: 'blob', mimeType: `${type}.presentationml.presentation`, compression: 'DEFLATE' });
}
