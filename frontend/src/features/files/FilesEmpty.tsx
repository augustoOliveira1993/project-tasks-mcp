import { FileUp } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { FILE_GROUPS } from './files-model';

/** Primeiro acesso: explica o que anexar antes de existir qualquer arquivo. */
export function FilesEmpty({ onUpload }: { onUpload: () => void }) {
  return <div className="grid gap-4">
    <div className="grid justify-items-center gap-3 rounded-ui-md border border-line bg-white px-4 py-10 text-center">
      <span className="grid size-16 place-items-center rounded-full bg-indigo-50 text-primary" aria-hidden="true"><FileUp className="size-7" /></span>
      <h2 className="font-display text-xl font-extrabold text-ink">Nenhum arquivo ainda</h2>
      <p className="max-w-lg text-ui-sm text-muted-strong">Anexe a spec, os fluxos e as telas para a equipe e a IA usarem. Arraste para qualquer lugar desta página.</p>
      <Button type="button" onClick={onUpload}>+ Anexar primeiro arquivo</Button>
    </div>
    <ul aria-label="Grupos de arquivos" className="m-0 grid list-none grid-cols-[repeat(auto-fit,minmax(200px,1fr))] gap-3 p-0">
      {FILE_GROUPS.map(group => <li key={group.id} className="grid content-start gap-1.5 rounded-ui-md border border-line bg-white p-4">
        <span className={`size-3 rounded-full ${group.dot}`} aria-hidden="true" />
        <h3 className="text-ui-md font-bold text-ink">{group.label}</h3>
        <p className="text-ui-sm text-muted-strong">{group.hint}</p>
      </li>)}
    </ul>
  </div>;
}
