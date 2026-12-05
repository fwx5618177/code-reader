import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import styles from './Reader.module.scss';

export function ReaderControls({ index, count, unit, setIndex, children }: {
  index: number; count: number; unit: string; setIndex: (index: number) => void; children?: ReactNode;
}) {
  const [entry, setEntry] = useState<{ at: number; text: string } | null>(null);
  const displayed = entry?.at === index ? entry.text : String(index);
  return <footer className={styles.readerFooter}>
    <div className={styles.navigation}>
      <button type="button" aria-label={`上一个${unit}`} disabled={index <= 1} onClick={() => setIndex(index - 1)}><ChevronLeft size={20} /></button>
      <form onSubmit={(event) => {
        event.preventDefault();
        const number = Number(displayed);
        if (Number.isInteger(number) && number >= 1 && number <= count) setIndex(number);
        setEntry(null);
      }}>
        <input aria-label={`跳转${unit}`} inputMode="numeric" value={displayed}
          onBlur={() => setEntry(null)} onChange={(event) => setEntry({ at: index, text: event.currentTarget.value })} />
        <span> / {count} {unit}</span>
      </form>
      <button type="button" aria-label={`下一个${unit}`} disabled={index >= count} onClick={() => setIndex(index + 1)}><ChevronRight size={20} /></button>
    </div>
    {children}
  </footer>;
}
