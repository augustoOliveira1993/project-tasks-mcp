import { useEffect, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { Task } from '../../api';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../components/ui/dialog';
import { reportFileName, type ReportMeta } from './report-export';
import { comparePeriods, comparisonLines, defaultConfig, displayName, periodWindow } from './report-config';
import { attentionItems, buildReport, formatGeneratedAt } from './report-model';
import { usePrint } from './use-print';

const width = 1280;
const height = 720;
const control = 'inline-flex min-h-11 items-center rounded-ui-md border border-white/30 px-4 text-sm font-semibold text-white hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white disabled:opacity-40';

function Slide({ kicker, title, footer, dark = false, children }: { kicker: string; title: string; footer: string; dark?: boolean; children: ReactNode }) {
  return <section aria-label={title} style={{ width, height }} className={`flex flex-col overflow-hidden px-[72px] pt-14 pb-8 ${dark ? 'bg-ink text-white' : 'bg-white text-ink'}`}>
    <p className={`text-[18px] font-bold tracking-wider ${dark ? 'text-[#aab4ff]' : 'text-accent-dark'}`}>{kicker}</p>
    <h2 className="mt-3 line-clamp-2 font-display text-[40px] leading-tight font-extrabold">{title}</h2>
    <div className="flex min-h-0 flex-1 flex-col justify-center">{children}</div>
    <p className={`text-[14px] ${dark ? 'text-[#c3cad8]' : 'text-muted-strong'}`}>{footer}</p>
  </section>;
}

function Column({ title, items, empty }: { title: string; items: string[]; empty: string }) {
  return <div className="min-w-0 flex-1">
    <h3 className="mb-2 font-display text-[24px] font-extrabold">{title}</h3>
    {items.length ? <ul>{items.map((item, index) => <li key={index} className="line-clamp-2 border-t border-line py-3 text-[20px] leading-snug">{item}</li>)}</ul>
      : <p className="border-t border-line py-3 text-[20px] text-muted-strong">{empty}</p>}
  </div>;
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export function buildSlides(tasks: Task[], meta: ReportMeta) {
  const config = meta.config ?? defaultConfig;
  const { sections } = config;
  const report = buildReport(tasks, meta.generatedAt, periodWindow(config, meta.generatedAt));
  const comparison = comparePeriods(tasks, config, meta.generatedAt);
  const name = (task: Task) => displayName(task.name, config.audience);
  const { counts } = report;
  const areas = report.areas.slice(0, 5);
  const mostOpen = [...report.areas].sort((left, right) => (right.scope - right.completed) - (left.scope - left.completed))[0];
  const showDeliveries = sections.deliveries && (config.audience === 'client' || config.period !== 'all');
  const total = 1 + (sections.indicators ? 2 : 0) + (showDeliveries ? 1 : 0) + (sections.next || sections.risks ? 1 : 0);
  let page = 1;
  const footer = () => `${meta.projectName} · dados de ${formatGeneratedAt(meta.generatedAt)} · ${page++} de ${total}`;
  const big = (value: number, label: string, tone = 'text-ink') => <div className="flex-1 border-t-4 border-line pt-4">
    <p className={`font-display text-[88px] leading-none font-extrabold tabular-nums ${tone}`}>{value}</p>
    <p className="mt-2 text-[22px] text-muted-strong">{label}</p>
  </div>;

  return [
    <Slide key="cover" kicker="RELATÓRIO DE RESULTADOS" title={meta.projectName} footer={footer()} dark>
      <p className="font-display text-[120px] leading-none font-extrabold text-[#aab4ff]">{report.percent}%</p>
      <p className="mt-4 text-[28px] text-[#c3cad8]">do escopo concluído · {report.completed} de {report.scope} tarefas</p>
    </Slide>,
    sections.indicators && <Slide key="results" kicker="RESULTADOS" title={`${plural(report.completed, 'entrega concluída', 'entregas concluídas')}; ${plural(report.remaining, 'ainda em aberto', 'ainda em aberto')}`} footer={footer()}>
      <div className="flex gap-10">
        {big(counts.concluida, 'Concluídas', 'text-tone-green')}
        {big(counts.em_revisao + counts.em_execucao, 'Em andamento ou revisão', 'text-tone-amber')}
        {big(counts.bloqueada, 'Bloqueadas', counts.bloqueada ? 'text-tone-red' : 'text-ink')}
        {big(counts.pendente, 'Pendentes')}
      </div>
      {comparison && <p className="mt-10 text-[20px] text-muted-strong">{comparisonLines(comparison).join(' · ')}</p>}
    </Slide>,
    sections.indicators && <Slide key="areas" kicker="PROGRESSO POR ÁREA" title={mostOpen && report.remaining ? `${mostOpen.label} concentra o trabalho restante` : 'Situação por área'} footer={footer()}>
      {areas.map(area => <div key={area.key} className="mb-6">
        <div className="mb-2 flex justify-between text-[20px]"><strong>{area.label}</strong><span className="tabular-nums text-muted-strong">{area.completed} de {area.scope} · {area.percent}%</span></div>
        <div className="h-5 overflow-hidden rounded-full bg-[#e3e7ef]"><div className="h-full bg-[#197c5b]" style={{ width: `${area.percent}%` }} /></div>
      </div>)}
      <p className="text-[16px] text-muted-strong">{report.areas.length > areas.length ? `Mostrando as ${areas.length} maiores de ${report.areas.length} áreas. ` : ''}Barra verde: parte concluída.</p>
    </Slide>,
    showDeliveries && <Slide key="deliveries" kicker="ENTREGAS" title={config.period === 'all' ? 'Entregas recentes' : 'Entregas do período'} footer={footer()}>
      <ul>{report.delivered.slice(0, 7).map(task => <li key={task._id} className="line-clamp-1 border-t border-line py-3 text-[20px]">{name(task)}</li>)}</ul>
      {!report.delivered.length && <p className="text-[20px] text-muted-strong">Nenhuma tarefa concluída neste período.</p>}
      {report.delivered.length > 7 && <p className="text-[16px] text-muted-strong">Mais {report.delivered.length - 7} no relatório completo.</p>}
    </Slide>,
    (sections.next || sections.risks) && <Slide key="next" kicker="O QUE VEM AGORA" title={sections.risks ? (sections.next ? 'Próximos passos e pontos de atenção' : 'Pontos de atenção') : 'Próximos passos'} footer={footer()}>
      <div className="flex gap-12">
        {sections.next && <Column title="Próximos passos" items={report.upNext.slice(0, 4).map(name)} empty="Não há tarefas na fila." />}
        {sections.risks && <Column title="Pontos de atenção" items={attentionItems(report)} empty="Nada exige atenção no momento." />}
      </div>
    </Slide>
  ].filter((slide): slide is Exclude<typeof slide, false> => slide !== false);
}

/** Maior escala em que o slide 16:9 cabe na janela, descontando a barra de controles. */
function useSlideScale() {
  const measure = () => typeof window === 'undefined' ? 1 : Math.min((window.innerWidth - 32) / width, (window.innerHeight - 112) / height);
  const [scale, setScale] = useState(measure);
  useEffect(() => {
    const update = () => setScale(measure());
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, []);
  return scale;
}

export function ReportPresentation({ tasks, meta, onClose }: { tasks: Task[]; meta: ReportMeta; onClose: () => void }) {
  const [index, setIndex] = useState(0);
  const [printing, setPrinting] = useState(false);
  const scale = useSlideScale();
  const slides = buildSlides(tasks, meta);
  const go = (next: number) => setIndex(Math.max(0, Math.min(slides.length - 1, next)));
  usePrint(printing, `${reportFileName(meta)}-slides`, () => setPrinting(false));

  function onKeyDown(event: KeyboardEvent) {
    // Espaço e Enter num botão já acionam o próprio botão.
    if (event.key === ' ' && (event.target as HTMLElement).closest('button')) return;
    const next = ['ArrowRight', 'PageDown', ' '].includes(event.key) ? index + 1 : ['ArrowLeft', 'PageUp'].includes(event.key) ? index - 1
      : event.key === 'Home' ? 0 : event.key === 'End' ? slides.length - 1 : null;
    if (next === null) return;
    event.preventDefault();
    go(next);
  }

  function toggleFullscreen() {
    const request = document.fullscreenElement ? document.exitFullscreen?.() : document.documentElement.requestFullscreen?.();
    request?.catch(() => { /* navegador recusou: a apresentação segue na janela */ });
  }

  function close() {
    if (document.fullscreenElement) void document.exitFullscreen?.();
    onClose();
  }

  return <Dialog open onOpenChange={open => { if (!open) close(); }}>
    <DialogContent showCloseButton={false} onKeyDown={onKeyDown} className="flex h-dvh max-h-dvh w-screen max-w-none flex-col items-center justify-center gap-3 rounded-none border-0 bg-[#0d131c] p-4">
      <DialogTitle className="sr-only">Apresentação · {meta.projectName}</DialogTitle>
      <DialogDescription className="sr-only">Use as setas para trocar de slide e Esc para sair.</DialogDescription>
      <div className="relative shrink-0 overflow-hidden rounded-ui-md" style={{ width: width * scale, height: height * scale }}>
        <div className="absolute top-0 left-0 origin-top-left" style={{ transform: `scale(${scale})` }}>{slides[index]}</div>
      </div>
      <div className="flex flex-wrap items-center justify-center gap-2">
        <button type="button" className={control} onClick={() => go(index - 1)} disabled={index === 0}>Anterior</button>
        <span className="min-w-16 text-center text-sm tabular-nums text-white" role="status">{index + 1} de {slides.length}</span>
        <button type="button" className={control} onClick={() => go(index + 1)} disabled={index === slides.length - 1}>Próximo</button>
        <button type="button" className={control} onClick={toggleFullscreen}>Tela cheia</button>
        <button type="button" className={control} onClick={() => setPrinting(true)}>Salvar slides em PDF</button>
        <button type="button" className={control} onClick={close}>Encerrar</button>
      </div>
    </DialogContent>
    {printing && createPortal(<div className="print-report print-slides">{slides}</div>, document.body)}
  </Dialog>;
}
