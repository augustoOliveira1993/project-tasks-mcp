import { useEffect } from 'react';

/** Imprime só depois que a versão para papel está no DOM; o título vira o nome sugerido do PDF. */
export function usePrint(printing: boolean, fileName: string, done: () => void) {
  useEffect(() => {
    if (!printing) return;
    const title = document.title;
    document.title = fileName;
    document.body.classList.add('printing-report');
    window.addEventListener('afterprint', done);
    window.print();
    return () => {
      window.removeEventListener('afterprint', done);
      document.body.classList.remove('printing-report');
      document.title = title;
    };
  }, [printing]);
}
