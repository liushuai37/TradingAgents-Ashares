import { useEffect, useRef } from "react";
import { type DirectoryResult, type Instrument, instrumentMetadata, pageSize } from "./instrument-search";

export function DirectoryFeedback({ result, onRetry }: { result: DirectoryResult; onRetry: () => void }) {
  if (!result)
    return (
      <div className="instrument-summary" role="status">
        正在读取 Tushare 目录…
      </div>
    );
  if ("error" in result)
    return (
      <>
        <div className="instrument-summary" role="status">
          目录未能载入
        </div>
        <div className="instrument-message">
          <p>{result.error}</p>
          <p>可直接输入完整代码。</p>
          <button type="button" onClick={onRetry}>
            重试
          </button>
        </div>
      </>
    );
  const { page } = result;
  return (
    <>
      <div className="instrument-summary" role="status">
        匹配 {page.total.toLocaleString("zh-CN")} 项
      </div>
      {page.stale && (
        <p className="instrument-note">
          沿用上次成功目录 · 更新于{" "}
          <time dateTime={page.updatedAt}>
            {new Date(page.updatedAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })}
          </time>
          （上海时间）
        </p>
      )}
      {page.warnings?.map((warning) => (
        <p className="instrument-note" key={warning}>
          {warning}
        </p>
      ))}
      {page.items.length === 0 && (
        <p className="instrument-note">没有匹配项。可更换关键词或直接输入完整代码。</p>
      )}
    </>
  );
}

export function DirectoryPagination({
  offset,
  count,
  total,
  onPage,
}: {
  offset: number;
  count: number;
  total: number;
  onPage: (n: number) => void;
}) {
  if (total <= pageSize) return null;
  return (
    <div className="instrument-pages">
      <span>
        {offset + 1}–{offset + count} / {total.toLocaleString("zh-CN")}
      </span>
      <button type="button" disabled={offset === 0} onClick={() => onPage(offset - pageSize)}>
        上一页
      </button>
      <button type="button" disabled={offset + count >= total} onClick={() => onPage(offset + pageSize)}>
        下一页
      </button>
    </div>
  );
}

export function DirectoryOptions({
  id,
  label,
  items,
  active,
  value,
  loading,
  onPick,
}: {
  id: string;
  label: string;
  items: Instrument[];
  active: number;
  value: string;
  loading: boolean;
  onPick: (item: Instrument) => void;
}) {
  const activeRow = useRef<HTMLButtonElement>(null);
  const activeSymbol = items[active]?.symbol;
  useEffect(() => {
    if (activeSymbol) activeRow.current?.scrollIntoView({ block: "nearest" });
  }, [activeSymbol]);
  return (
    <div className="instrument-options" role="listbox" id={id} aria-label={label} aria-busy={loading}>
      {items.map((item, index) => (
        <button
          type="button"
          role="option"
          tabIndex={-1}
          id={`${id}-${item.symbol}`}
          key={item.symbol}
          ref={index === active ? activeRow : undefined}
          aria-selected={value === item.symbol}
          data-active={index === active || undefined}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onPick(item)}
        >
          <span className="instrument-option-name">{item.name}</span>
          <span className="instrument-option-symbol">{item.symbol}</span>
          <span className="instrument-option-meta">{instrumentMetadata(item)}</span>
        </button>
      ))}
    </div>
  );
}
