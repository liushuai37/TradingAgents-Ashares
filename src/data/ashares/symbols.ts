/** Tushare identifier formats shared by the query service and the web forms. */
export const instrumentCodes = {
  stock: /^(?:\d{6}\.(?:SH|SZ|BJ)|T\d{6}\.SH)$/,
  index: /^[A-Z0-9]{1,32}\.(SH|SZ|BJ|CSI|CNI)$/,
  industry: /^\d{6}\.SI$/,
};
