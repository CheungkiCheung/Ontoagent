import type { OntologyHints } from '../engine/bootstrap.ts'

/**
 * Curated vocabulary for the normalized UCI Online Retail II dataset.
 * The hints describe the real source tables; they do not contain evaluation
 * questions or expected answers. Shared names stay deliberately unambiguous:
 * "country" belongs to invoices, while customers use "customer country".
 */
export const retailHints: OntologyHints = {
  entities: {
    invoice_lines: {
      label: 'Invoice lines',
      description:
        'One product line on an invoice. Includes cancellation lines with negative quantities and zero-price lines.',
      synonyms: ['order lines', 'sales lines', 'line items'],
    },
    invoices: {
      label: 'Invoices',
      description:
        'Invoice headers. An invoice is one transaction and can have several invoice lines.',
      synonyms: ['orders', 'sales orders'],
    },
    products: {
      label: 'Products',
      description: 'Product catalogue keyed by stock code.',
      synonyms: ['catalogue products', 'items', 'SKUs'],
    },
    customers: {
      label: 'Customers',
      description: 'Customers with a non-null source Customer ID. Country is from their latest invoice.',
      synonyms: ['clients', 'buyers'],
    },
  },
  properties: {
    'invoice_lines.invoiceNo': {
      label: 'Invoice number',
      description: 'Invoice this line belongs to. Cancelled invoice numbers start with C.',
      synonyms: ['invoice number', 'invoice no'],
    },
    'invoice_lines.stockCode': {
      label: 'Stock code',
      description: 'Product code on this invoice line.',
      synonyms: ['stock code', 'product code', 'item code', 'SKU'],
    },
    'invoice_lines.quantity': {
      label: 'Quantity',
      description: 'Quantity on this line. Cancellation lines have negative quantities.',
      synonyms: ['units', 'quantity', 'volume'],
    },
    'invoice_lines.unitPrice': {
      label: 'Unit price',
      description: 'Price per unit in GBP on this line.',
      synonyms: ['unit price', 'price per unit'],
    },
    'invoice_lines.lineAmount': {
      label: 'Line amount',
      description:
        'Rounded quantity * unit_price in GBP. Includes negative cancellation lines and zero-price lines.',
      synonyms: ['line value', 'line amount', 'line revenue'],
    },
    'invoices.invoiceDate': {
      label: 'Invoice date',
      description:
        'Earliest timestamp for the invoice, stored as ISO text. Use YYYY-MM-DD bounds in filters.',
      synonyms: ['invoice date', 'order date', 'purchase date'],
    },
    'invoices.customerId': {
      label: 'Customer ID',
      description: 'Customer ID on the invoice; can be NULL for guest transactions.',
      synonyms: ['customer id', 'customer number'],
    },
    'invoices.country': {
      label: 'Invoice country',
      description: 'Country recorded on the invoice.',
      synonyms: ['country', 'invoice country'],
    },
    'invoices.isCancellation': {
      label: 'Cancellation flag',
      description: '1 when the invoice starts with C (cancelled), otherwise 0.',
      synonyms: ['cancellation flag', 'cancelled invoice', 'cancellation'],
    },
    'customers.customerId': {
      label: 'Customer record ID',
      description: 'Customer identifier in the customer dimension.',
      synonyms: ['customer record id'],
    },
    'customers.country': {
      label: 'Customer country',
      description: 'Country on the customer latest invoice, not necessarily their first country.',
      synonyms: ['customer country'],
    },
    'products.stockCode': {
      label: 'Catalogue stock code',
      description: 'Product code in the product catalogue.',
      synonyms: ['catalogue stock code'],
    },
    'products.description': {
      label: 'Product description',
      description: 'Most frequent non-empty description for a stock code.',
      synonyms: ['product description', 'product name', 'item description'],
    },
  },
  relations: {
    'invoice_lines.invoice_no': {
      label: 'Invoice of line',
      synonyms: ['line belongs to invoice'],
    },
    'invoice_lines.stock_code': {
      label: 'Product of line',
      synonyms: ['line item product'],
    },
    'invoices.customer_id': {
      label: 'Customer of invoice',
      synonyms: ['invoice customer'],
    },
  },
  metrics: [
    {
      name: 'net_revenue',
      label: 'Net revenue',
      description:
        'Sum of line amount in GBP, including negative cancellation lines. The default meaning of revenue or sales here.',
      entity: 'invoice_lines',
      agg: 'sum',
      property: 'line_amount',
      unit: 'GBP',
      synonyms: ['revenue', 'sales', 'sales value', 'net sales', 'turnover'],
    },
    {
      name: 'gross_revenue',
      label: 'Gross revenue',
      description: 'Sum of line amount for non-cancelled invoices only. Excludes all invoices starting with C.',
      entity: 'invoice_lines',
      agg: 'sum',
      property: 'line_amount',
      unit: 'GBP',
      synonyms: ['gross sales', 'completed revenue'],
      where: [{ field: 'invoices.isCancellation', op: 'eq', value: 0 }],
    },
    {
      name: 'units_sold',
      label: 'Units sold (net)',
      description:
        'Sum of quantity, including negative cancellation lines. This is the default units or quantity meaning.',
      entity: 'invoice_lines',
      agg: 'sum',
      property: 'quantity',
      synonyms: ['units', 'quantity', 'volume'],
    },
    {
      name: 'gross_units_sold',
      label: 'Gross units sold',
      description: 'Sum of quantity for non-cancelled invoices only.',
      entity: 'invoice_lines',
      agg: 'sum',
      property: 'quantity',
      synonyms: ['gross units'],
      where: [{ field: 'invoices.isCancellation', op: 'eq', value: 0 }],
    },
    {
      name: 'invoice_line_count',
      label: 'Invoice line count',
      description: 'Number of invoice lines, including cancellation and zero-price lines.',
      entity: 'invoice_lines',
      agg: 'count',
      synonyms: ['line count', 'number of lines', 'line items', 'number of invoice lines'],
    },
    {
      name: 'invoice_count',
      label: 'Invoice count',
      description: 'Number of distinct invoices, including cancelled invoices.',
      entity: 'invoices',
      agg: 'count-distinct',
      property: 'invoice_no',
      synonyms: ['number of invoices', 'orders', 'order count'],
    },
    {
      name: 'cancelled_invoice_count',
      label: 'Cancelled invoices',
      description: 'Number of invoices whose number starts with C.',
      entity: 'invoices',
      agg: 'count',
      synonyms: ['number of cancelled invoices', 'cancellations', 'cancelled invoice count'],
      where: [{ field: 'invoices.isCancellation', op: 'eq', value: 1 }],
    },
    {
      name: 'cancelled_line_count',
      label: 'Cancelled lines',
      description: 'Number of invoice lines belonging to a cancelled invoice.',
      entity: 'invoice_lines',
      agg: 'count',
      synonyms: ['number of cancelled lines', 'cancellation lines'],
      where: [{ field: 'invoices.isCancellation', op: 'eq', value: 1 }],
    },
    {
      name: 'customer_count',
      label: 'Customer count',
      description: 'Number of distinct non-null Customer IDs on invoices.',
      entity: 'invoices',
      agg: 'count-distinct',
      property: 'customer_id',
      synonyms: ['number of customers', 'active customers', 'customers'],
    },
    {
      name: 'products_sold_count',
      label: 'Products sold',
      description: 'Number of distinct stock codes appearing on invoice lines.',
      entity: 'invoice_lines',
      agg: 'count-distinct',
      property: 'stock_code',
      synonyms: ['number of products sold', 'distinct products sold'],
    },
    {
      name: 'catalog_product_count',
      label: 'Catalogue products',
      description: 'Number of products in the product catalogue, including products with no recorded description.',
      entity: 'products',
      agg: 'count',
      synonyms: ['catalogue size', 'number of catalogue products'],
    },
    {
      name: 'avg_unit_price',
      label: 'Average unit price',
      description: 'Average line unit price in GBP.',
      entity: 'invoice_lines',
      agg: 'avg',
      property: 'unit_price',
      unit: 'GBP',
      synonyms: ['average price', 'mean unit price'],
    },
    {
      name: 'avg_line_value',
      label: 'Average line value',
      description: 'Average line amount in GBP, including negative cancellation lines.',
      entity: 'invoice_lines',
      agg: 'avg',
      property: 'line_amount',
      unit: 'GBP',
      synonyms: ['average line amount'],
    },
  ],
}
