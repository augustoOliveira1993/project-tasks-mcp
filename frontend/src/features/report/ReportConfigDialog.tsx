import { useState } from 'react';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui/dialog';
import { areaLabel } from '../../lib/labels';
import { audienceSections, audiences, defaultConfig, sectionOptions, type ReportConfig, type ReportPeriod } from './report-config';

const field = 'flex min-w-0 flex-col gap-1 text-ui-sm font-semibold text-muted-strong';
const control = 'h-11 w-full min-w-0 rounded-ui-md border border-line-strong bg-surface px-3 text-ui-md font-medium text-ink';
const check = 'flex min-h-11 cursor-pointer items-center gap-3 text-ui-md';

export function ReportConfigDialog({ config, areas, features, onApply, onClose }: {
  config: ReportConfig; areas: string[]; features: Array<{ _id: string; name: string }>; onApply: (config: ReportConfig) => void; onClose: () => void;
}) {
  const [draft, setDraft] = useState(config);
  const set = (patch: Partial<ReportConfig>) => setDraft(current => ({ ...current, ...patch }));
  // Comparar exige um início definido para saber o tamanho do período anterior.
  const bounded = draft.period === '7' || draft.period === '30' || (draft.period === 'custom' && Boolean(draft.from));
  const invalid = draft.period === 'custom' && Boolean(draft.from && draft.to) && draft.from > draft.to;

  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent className="max-h-[90dvh] max-w-2xl overflow-y-auto">
      <DialogHeader>
        <DialogTitle>Configurar relatório</DialogTitle>
        <DialogDescription>Vale para a tela, a apresentação e a exportação.</DialogDescription>
      </DialogHeader>
      <fieldset className="grid gap-2 sm:grid-cols-3">
        <legend className="mb-2 text-ui-md font-bold">Para quem é o relatório?</legend>
        {audiences.map(option => <label key={option.value} className="flex cursor-pointer items-start gap-3 rounded-ui-md border border-line-strong p-3 has-checked:border-primary has-checked:bg-accent">
          <input type="radio" name="report-audience" className="mt-0.5 size-4 accent-primary" checked={draft.audience === option.value} onChange={() => set({ audience: option.value, sections: audienceSections[option.value] })} />
          <span><span className="block text-ui-md font-semibold">{option.label}</span><span className="text-ui-sm text-muted-strong">{option.hint}</span></span>
        </label>)}
      </fieldset>
      <div className="grid gap-3 sm:grid-cols-3">
        <label className={field}>Período<select className={control} value={draft.period} onChange={event => set({ period: event.target.value as ReportPeriod })}>
          <option value="all">Todo o histórico</option><option value="7">Últimos 7 dias</option><option value="30">Últimos 30 dias</option><option value="custom">Personalizado</option>
        </select></label>
        <label className={field}>Feature<select className={control} value={draft.featureId} onChange={event => set({ featureId: event.target.value })}>
          <option value="">Todas</option>{features.map(feature => <option key={feature._id} value={feature._id}>{feature.name}</option>)}
        </select></label>
        <label className={field}>Área<select className={control} value={draft.area} onChange={event => set({ area: event.target.value })}>
          <option value="">Todas</option>{areas.map(area => <option key={area} value={area}>{areaLabel(area)}</option>)}
        </select></label>
        {draft.period === 'custom' && <>
          <label className={field}>De<input type="date" className={control} value={draft.from} onChange={event => set({ from: event.target.value })} /></label>
          <label className={field}>Até<input type="date" className={control} value={draft.to} onChange={event => set({ to: event.target.value })} /></label>
        </>}
      </div>
      {invalid && <p className="text-ui-sm text-tone-red" role="alert">A data inicial é posterior à final.</p>}
      <label className={check}>
        <input type="checkbox" className="size-4 accent-primary" checked={bounded && draft.compare} disabled={!bounded} onChange={event => set({ compare: event.target.checked })} />
        Comparar com o período anterior
      </label>
      <p className="text-ui-sm text-muted-strong">O período vale para as entregas e a comparação, datadas pela última atualização da tarefa. Os indicadores mostram a situação atual.</p>
      <fieldset className="grid gap-x-4 sm:grid-cols-2">
        <legend className="mb-1 text-ui-md font-bold">Seções</legend>
        {sectionOptions.map(option => <label key={option.value} className={check}>
          <input type="checkbox" className="size-4 accent-primary" checked={draft.sections[option.value]} onChange={event => set({ sections: { ...draft.sections, [option.value]: event.target.checked } })} />
          {option.label}
        </label>)}
      </fieldset>
      <DialogFooter>
        <Button type="button" variant="ghost" className="sm:mr-auto" onClick={() => setDraft(defaultConfig)}>Restaurar padrão</Button>
        <Button type="button" variant="outline" onClick={onClose}>Cancelar</Button>
        <Button type="button" disabled={invalid} onClick={() => onApply({ ...draft, compare: bounded && draft.compare })}>Aplicar</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
