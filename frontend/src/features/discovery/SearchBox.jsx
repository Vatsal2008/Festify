// features/discovery/SearchBox.jsx — search with instant suggestions.
//
// An ARIA combobox: type and a list of matching events appears under the
// field (from the cached /events/suggest endpoint); arrow keys move through
// it, Enter opens the highlighted event or runs the full search, Escape
// closes. "/" focuses the field from anywhere on the page, the way people
// expect from a search-first site.
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { eventsApi } from '@/lib/api/endpoints';
import { prefetchEvent } from '@/lib/prefetch';
import { SearchIcon, XIcon, CalendarIcon, MapPinIcon } from '@/components/icons/Icons';
import { Btn, useDebounced } from '@/ui';
import { format } from 'date-fns';

function when(dt) {
  try { return format(new Date(dt), 'd MMM'); } catch { return ''; }
}

export default function SearchBox({
  value, onChange, onSubmit, placeholder = 'Search fests, colleges, venues…',
  autoFocus = false, hotkey = true, size = 'lg', id: idProp,
}) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const inputRef = useRef(null);
  const boxRef = useRef(null);
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);

  const term = useDebounced(value.trim(), 180);
  const enabled = open && term.length >= 2;
  const { data, isFetching } = useQuery({
    queryKey: ['events', 'suggest', term.toLowerCase()],
    queryFn: ({ signal }) => eventsApi.suggest(term, signal),
    enabled,
    staleTime: 60_000,
    // Show the previous term's list while the next one loads: no flicker.
    placeholderData: (previous) => previous,
  });
  const items = useMemo(() => (enabled ? (data?.items ?? []) : []), [enabled, data]);

  // "/" focuses the field unless the user is already typing somewhere.
  useEffect(() => {
    if (!hotkey) return undefined;
    const onKey = (e) => {
      const el = document.activeElement;
      const typing = el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
      if (e.key === '/' && !typing && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        inputRef.current?.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [hotkey]);

  // Click/tap outside closes the list.
  useEffect(() => {
    const away = (e) => { if (boxRef.current && !boxRef.current.contains(e.target)) setOpen(false); };
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, []);

  useEffect(() => { setActive(-1); }, [term]);
  useEffect(() => { if (active >= 0 && items[active]) prefetchEvent(qc, items[active].id); }, [active, items, qc]);

  const go = (item) => { setOpen(false); navigate(`/events/${item.id}`); };

  const onKeyDown = (e) => {
    if (e.key === 'ArrowDown' && items.length) {
      e.preventDefault(); setOpen(true); setActive((i) => (i + 1) % items.length);
    } else if (e.key === 'ArrowUp' && items.length) {
      e.preventDefault(); setActive((i) => (i <= 0 ? items.length - 1 : i - 1));
    } else if (e.key === 'Escape') {
      if (open) { e.preventDefault(); setOpen(false); } else if (value) onChange('');
    } else if (e.key === 'Enter' && open && active >= 0 && items[active]) {
      e.preventDefault(); go(items[active]);
    }
  };

  const submit = (e) => { e.preventDefault(); setOpen(false); onSubmit?.(value.trim()); };
  const showList = open && term.length >= 2 && (items.length > 0 || !isFetching);

  return (
    <form className="fx-search" role="search" onSubmit={submit} ref={boxRef}>
      <label htmlFor={idProp || `${listId}-input`} className="fx-sr">Search events</label>
      <span className="fx-search__icon" aria-hidden="true"><SearchIcon size={20} /></span>
      <input
        id={idProp || `${listId}-input`}
        ref={inputRef}
        className="fx-field"
        style={size === 'md' ? { minHeight: 48 } : undefined}
        type="search"
        inputMode="search"
        enterKeyHint="search"
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        autoFocus={autoFocus}
        placeholder={placeholder}
        value={value}
        onChange={(e) => { onChange(e.target.value); setOpen(true); }}
        onFocus={() => setOpen(true)}
        onKeyDown={onKeyDown}
        role="combobox"
        aria-expanded={showList}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={active >= 0 ? `${listId}-${active}` : undefined}
      />
      {value && (
        <span className="fx-search__clear">
          <Btn variant="quiet" size="sm" icon aria-label="Clear search" onClick={() => { onChange(''); inputRef.current?.focus(); }}>
            <XIcon size={18} />
          </Btn>
        </span>
      )}

      {showList && (
        <ul className="fx-suggest" id={listId} role="listbox" aria-label="Matching events">
          {items.map((it, i) => (
            <li
              key={it.id}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === active}
              className="fx-suggest__item"
              data-active={i === active}
              onPointerEnter={() => { setActive(i); }}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => go(it)}
            >
              <span className="fx-suggest__title">{it.title}</span>
              <span className="fx-suggest__meta">
                <CalendarIcon size={12} /> {when(it.starts_at)}
                {it.venue && <><MapPinIcon size={12} /> {it.venue}</>}
              </span>
            </li>
          ))}
          {items.length === 0 && <li className="fx-suggest__none" role="presentation">No quick matches.</li>}
          <li role="presentation" className="fx-suggest__all">
            <button type="submit" onMouseDown={(e) => e.preventDefault()}>
              See all results for “{term}” <span className="fx-kbd">↵</span>
            </button>
          </li>
        </ul>
      )}
    </form>
  );
}
