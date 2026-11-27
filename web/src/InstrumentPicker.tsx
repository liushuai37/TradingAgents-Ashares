import { CloseOutlined, DownOutlined } from "@ant-design/icons";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { symbolInputs } from "./dataset-query";
import { DirectoryFeedback, DirectoryOptions, DirectoryPagination } from "./InstrumentResults";
import {
  type DirectoryResult,
  enterChoice,
  type Instrument,
  type InstrumentKind,
  instrumentPagePath,
  keyCommand,
  lookupInstrument,
  manualSymbol,
  moveOption,
  readDirectory,
  rememberInstrument,
} from "./instrument-search";
import "./instrument-picker.css";

type PickerProps = {
  id: string;
  kind: InstrumentKind;
  label?: string;
  value: string;
  required?: boolean;
  onChange: (symbol: string) => void;
};

type DirectoryResponse = { path: string; attempt: number; result: DirectoryResult };

function useDirectory(path: string, open: boolean, debounce: boolean, attempt: number) {
  const [result, setResult] = useState<DirectoryResponse | null>(null);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const timer = window.setTimeout(
      async () => {
        const response = await readDirectory(path, controller.signal);
        if (!controller.signal.aborted) setResult({ path, attempt, result: response });
      },
      debounce ? 180 : 0,
    );
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [path, open, debounce, attempt]);
  return result?.path === path && result.attempt === attempt ? result.result : null;
}

const directoryNames = { stock: "股票", index: "指数", industry: "申万指数" };

export function InstrumentPicker(props: PickerProps) {
  return <DirectoryInput key={props.kind} {...props} />;
}

function DirectoryInput({ id, kind, label = directoryNames[kind], value, required, onChange }: PickerProps) {
  const input = useRef<HTMLInputElement>(null);
  const selectAfterPick = useRef(false);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<{ text: string; symbol: string } | null>(null);
  const [offset, setOffset] = useState(0);
  const [active, setActive] = useState(-1);
  const [attempt, setAttempt] = useState(0);
  const searchText = draft?.symbol === value ? draft.text : null;
  const query = searchText?.trim() ?? "";
  const path = instrumentPagePath(kind, query, offset);
  const result = useDirectory(path, open, Boolean(query), attempt);
  const page = result && "page" in result ? result.page : null;
  const items = page?.items ?? [];
  const activeSymbol = items[active]?.symbol;
  const chosenName = lookupInstrument(kind, value)?.name;
  const listId = `${id}-options`;

  useEffect(() => {
    if (!open && selectAfterPick.current) {
      selectAfterPick.current = false;
      input.current?.select();
    }
  }, [open]);

  function edit(text: string) {
    const symbol = manualSymbol(kind, text);
    setDraft({ text: symbol || text, symbol });
    setOffset(0);
    setActive(-1);
    setOpen(true);
    onChange(symbol);
  }

  function choose(item: Instrument) {
    setDraft(null);
    rememberInstrument(kind, item);
    selectAfterPick.current = true;
    setOffset(0);
    setActive(-1);
    input.current?.focus();
    setOpen(false);
    onChange(item.symbol);
  }

  function changePage(next: number) {
    input.current?.focus();
    setActive(-1);
    setOffset(next);
  }

  function navigate(event: KeyboardEvent<HTMLInputElement>) {
    const composing = event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
    const command = keyCommand(event.key, open, composing);
    if (!command) return;
    event.preventDefault();
    if (command === "next" || command === "previous") {
      setOpen(true);
      setActive(moveOption(active, items.length, command === "next" ? 1 : -1));
    } else if (command === "choose") {
      const match = enterChoice(items, active, page?.total, query);
      if (match) choose(match);
      else if (value) setOpen(false);
    } else {
      setOpen(false);
      setActive(-1);
    }
  }

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Close the popup when focus leaves the input and its auxiliary buttons.
    <div
      className="instrument-picker"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setOpen(false);
          setActive(-1);
        }
      }}
    >
      <label htmlFor={id}>{label}</label>
      <div className="instrument-control">
        <input
          id={id}
          ref={input}
          role="combobox"
          aria-expanded={open}
          aria-autocomplete="list"
          aria-controls={open ? listId : undefined}
          aria-activedescendant={open && activeSymbol ? `${listId}-${activeSymbol}` : undefined}
          aria-describedby={chosenName ? `${id}-selection` : undefined}
          required={required}
          pattern={symbolInputs[kind].pattern}
          title={symbolInputs[kind].hint}
          autoComplete="off"
          spellCheck={false}
          placeholder="搜索名称或代码"
          value={searchText ?? value}
          onFocus={(event) => {
            if (manualSymbol(kind, event.currentTarget.value)) event.currentTarget.select();
            setOpen(true);
          }}
          onClick={() => setOpen(true)}
          onChange={(event) => edit(event.target.value)}
          onKeyDown={navigate}
        />
        <div className="instrument-buttons">
          {(searchText || value) && (
            <button
              type="button"
              aria-label={`清除${label}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                input.current?.focus();
                edit("");
              }}
            >
              <CloseOutlined />
            </button>
          )}
          <button
            type="button"
            aria-label={`${open ? "收起" : "浏览"}${directoryNames[kind]}目录`}
            aria-expanded={open}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              input.current?.focus();
              setOpen(!open);
              setActive(-1);
            }}
          >
            <DownOutlined />
          </button>
        </div>
        {open && (
          <div className="instrument-popup">
            <DirectoryFeedback
              result={result}
              onRetry={() => {
                input.current?.focus();
                setAttempt((n) => n + 1);
              }}
            />
            <DirectoryOptions
              id={listId}
              label={`${directoryNames[kind]}搜索结果`}
              items={items}
              active={active}
              value={value}
              loading={!result}
              onPick={choose}
            />
            {page && (
              <DirectoryPagination
                offset={offset}
                total={page.total}
                count={items.length}
                onPage={changePage}
              />
            )}
          </div>
        )}
      </div>
      {chosenName && (
        <small id={`${id}-selection`} className="instrument-selected-name">
          {chosenName}
        </small>
      )}
    </div>
  );
}
