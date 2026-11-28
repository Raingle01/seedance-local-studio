import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { cn } from '@/lib/utils';

// Prompts can be up to 10,000 characters. Long ones collapse to three lines
// with an expand toggle; whether they collapse is measured against the real
// rendered height, so the estimate only picks the optimistic first frame.
const probablyLong = (text: string) => text.length > 120 || text.split('\n').length > 4;

export function PromptBubble({ text, placeholder }: { text: string; placeholder?: string }) {
  const [expanded, setExpanded] = useState(false);
  const [collapsible, setCollapsible] = useState(() => probablyLong(text));
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    const node = ref.current;
    if (expanded || !node) return;
    const measure = () => setCollapsible(node.scrollHeight > node.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [text, expanded]);
  return (
    <Card className="rounded-xl rounded-br-sm border-primary/15 bg-primary/7 shadow-none"><CardContent className="px-4 py-3">
      <p ref={ref} className={cn('whitespace-pre-wrap break-words text-[13px] leading-7', collapsible && !expanded && 'prompt-collapsed')}>{text || placeholder}</p>
      {collapsible || expanded ? <button type="button" aria-expanded={expanded} onClick={() => setExpanded(value => !value)} className="mt-1.5 flex items-center gap-1 text-[11px] text-muted-foreground transition-colors hover:text-foreground">{expanded ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}{expanded ? '收起' : '展开全部'}</button> : null}
    </CardContent></Card>
  );
}
