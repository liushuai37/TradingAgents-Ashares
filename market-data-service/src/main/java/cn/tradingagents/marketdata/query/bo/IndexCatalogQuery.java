package cn.tradingagents.marketdata.query.bo;

import java.util.List;
import java.util.Map;

public record IndexCatalogQuery(List<String> symbols, IndexKind kind, PageRequest page) {
    public IndexCatalogQuery {
        symbols = List.copyOf(symbols);
    }

    public static IndexCatalogQuery from(Map<String, String> params) {
        var input = new QueryParameters(params);
        return new IndexCatalogQuery(input.indices("symbols"), IndexKind.parse(input.take("kind")), input.finishPage());
    }
}
