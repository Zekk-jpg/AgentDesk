import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { errorText } from './data';
import { t } from './i18n';

/** Providers such as OpenRouter list hundreds of models; the rest appears as the search narrows. */
const MAX_SHOWN = 100;

/** Models whose name contains every word typed, in the provider's order. */
export function filterModels(models: string[], query: string): string[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return models.filter((m) => words.every((w) => m.toLowerCase().includes(w)));
}

/** A model name with the provider's models to search and pick from; any other name can be typed. */
export function ModelPicker({
  providerId,
  value,
  onChange,
  onPick
}: {
  providerId: string | null;
  value: string;
  onChange(model: string): void;
  onPick(model: string): void;
}) {
  const id = useId();
  const [models, setModels] = useState<string[]>([]);
  const [note, setNote] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  // The list starts complete and is filtered only once something is typed.
  const [typed, setTyped] = useState(false);
  const [active, setActive] = useState(-1);
  const list = useRef<HTMLUListElement>(null);

  useEffect(() => {
    setModels([]);
    setNote(null);
    if (!providerId) return;
    let stale = false;
    setNote(t('Loading models…'));
    window.agentDesk.providers.listModels(providerId).then(
      (found) => {
        if (stale) return;
        setModels(found);
        setNote(found.length ? null : t('The provider listed no models; type the model name.'));
      },
      (err: unknown) => !stale && setNote(t("Couldn't load models: {error}", { error: errorText(err) }))
    );
    return () => {
      stale = true;
    };
  }, [providerId]);

  useEffect(() => {
    list.current?.children[active]?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const matches = typed ? filterModels(models, value) : models;
  const shown = matches.slice(0, MAX_SHOWN);

  const close = () => {
    setOpen(false);
    setTyped(false);
    setActive(-1);
  };
  const pick = (model: string) => {
    onPick(model);
    close();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setOpen(true);
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActive((i) => Math.min(shown.length - 1, Math.max(0, i + step)));
    } else if (event.key === 'Enter' && open && shown[active]) {
      event.preventDefault();
      pick(shown[active]);
    } else if (event.key === 'Escape' && open) {
      event.preventDefault(); // closes the list, not the dialog around it
      close();
    }
  };

  return (
    <div className="model-picker">
      <label htmlFor={id}>{t('Model')}</label>
      <input
        id={id}
        role="combobox"
        aria-expanded={open && shown.length > 0}
        aria-controls={`${id}-list`}
        aria-activedescendant={active >= 0 ? `${id}-${active}` : undefined}
        autoComplete="off"
        spellCheck={false}
        value={value}
        placeholder={models.length ? t('Search {n} models…', { n: models.length }) : t('Model name')}
        onFocus={() => setOpen(true)}
        onClick={() => setOpen(true)}
        onBlur={close}
        onKeyDown={onKeyDown}
        onChange={(e) => {
          onChange(e.target.value);
          setOpen(true);
          setTyped(true);
          setActive(-1);
        }}
      />
      {open && shown.length > 0 && (
        <ul id={`${id}-list`} className="model-list" role="listbox" aria-label={t('Models')} ref={list}>
          {shown.map((model, i) => (
            <li
              key={model}
              id={`${id}-${i}`}
              role="option"
              aria-selected={model === value}
              className={i === active ? 'active' : undefined}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(model)}
            >
              {model}
            </li>
          ))}
          {matches.length > shown.length && (
            <li className="muted small" role="presentation">
              {t('{n} more: type to search', { n: matches.length - shown.length })}
            </li>
          )}
        </ul>
      )}
      {open && typed && models.length > 0 && matches.length === 0 && (
        <span className="muted small">{t("Not in the provider's list; it is used as typed.")}</span>
      )}
      {note && <span className="muted small">{note}</span>}
    </div>
  );
}
