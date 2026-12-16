import { mkdirSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { EvalCase } from '../domain/evolution.ts'
import type { OntologyHints } from '../engine/bootstrap.ts'

/**
 * A small commerce warehouse used by the demo and the tests. Amounts are
 * stored in cents, so metric scaling is exercised rather than assumed.
 */
export function seedCommerceDatabase(path: string): void {
  mkdirSync(dirname(path), { recursive: true })
  rmSync(path, { force: true })
  const db = new DatabaseSync(path)
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE customers (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      region TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE products (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      unit_cost_cents INTEGER NOT NULL
    );
    CREATE TABLE orders (
      id INTEGER PRIMARY KEY,
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      status TEXT NOT NULL,
      ordered_at TEXT NOT NULL,
      total_cents INTEGER NOT NULL
    );
    CREATE TABLE order_items (
      id INTEGER PRIMARY KEY,
      order_id INTEGER NOT NULL REFERENCES orders(id),
      product_id INTEGER NOT NULL REFERENCES products(id),
      quantity INTEGER NOT NULL,
      unit_price_cents INTEGER NOT NULL
    );

    INSERT INTO customers (id, name, region, created_at) VALUES
      (1, '张伟', '华东', '2023-05-01'),
      (2, '李娜', '华北', '2024-01-10'),
      (3, '王芳', '华东', '2024-03-15'),
      (4, '赵磊', '华南', '2024-07-20'),
      (5, '陈静', '华北', '2025-02-05');

    INSERT INTO products (id, name, category, unit_cost_cents) VALUES
      (1, '机械键盘', '电子', 18000),
      (2, '无线鼠标', '电子', 7000),
      (3, '手冲咖啡', '食品', 4000),
      (4, '笔记本', '办公', 5000),
      (5, '桌面台灯', '办公', 9000);

    INSERT INTO orders (id, customer_id, status, ordered_at, total_cents) VALUES
      (1, 1, 'completed', '2024-01-05', 42800),
      (2, 2, 'completed', '2024-02-10', 14700),
      (3, 1, 'cancelled', '2024-03-01', 15900),
      (4, 3, 'completed', '2024-04-15', 67700),
      (5, 2, 'completed', '2025-01-05', 15900),
      (6, 3, 'completed', '2024-11-11', 19700),
      (7, 4, 'completed', '2024-06-01', 38700),
      (8, 4, 'cancelled', '2024-12-20', 6800),
      (9, 5, 'completed', '2025-03-03', 29900),
      (10, 1, 'completed', '2024-08-08', 7900),
      (11, 5, 'completed', '2024-09-09', 7900);

    INSERT INTO order_items (id, order_id, product_id, quantity, unit_price_cents) VALUES
      (1, 1, 1, 1, 29900),
      (2, 1, 2, 1, 12900),
      (3, 2, 4, 1, 7900),
      (4, 2, 3, 1, 6800),
      (5, 3, 5, 1, 15900),
      (6, 4, 1, 2, 59800),
      (7, 4, 4, 1, 7900),
      (8, 5, 5, 1, 15900),
      (9, 6, 3, 1, 6800),
      (10, 6, 2, 1, 12900),
      (11, 7, 2, 3, 38700),
      (12, 8, 3, 1, 6800),
      (13, 9, 1, 1, 29900),
      (14, 10, 4, 1, 7900),
      (15, 11, 4, 1, 7900);
  `)
  db.close()
}

/**
 * Business names and reviewed metric definitions. In the extraction phase,
 * these should come from customer documents or an LLM proposal. They are
 * explicit here because this slice tests the engine, not extraction quality.
 */
export const commerceHints: OntologyHints = {
  entities: {
    customers: { label: '客户', synonyms: ['客户', '顾客'] },
    products: { label: '商品', synonyms: ['商品', '产品'] },
    orders: { label: '订单', synonyms: ['订单'] },
    order_items: { label: '订单明细', synonyms: ['订单明细', '订单行'] },
  },
  properties: {
    'customers.name': { label: '客户名称', synonyms: ['客户名称', '客户名'] },
    'customers.region': { label: '区域', synonyms: ['地区', '大区'] },
    'customers.created_at': { label: '注册时间', synonyms: ['注册日期'], role: 'time' },
    'products.name': { label: '商品名称', synonyms: ['商品名称', '商品名', '商品', '产品名称'] },
    'products.category': { label: '品类', synonyms: ['分类', '类目'] },
    'orders.status': { label: '订单状态', synonyms: ['订单状态', '状态'] },
    'orders.ordered_at': { label: '下单时间', synonyms: ['下单时间', '下单日期', '订单日期'], role: 'time' },
    'orders.total_cents': { label: '订单金额', synonyms: ['订单金额', '成交金额'] },
    'order_items.quantity': { label: '数量', synonyms: ['数量', '件数', '购买数量'] },
    'order_items.unit_price_cents': { label: '单价', synonyms: ['单价'] },
  },
  metrics: [
    {
      name: 'revenue',
      label: '订单金额',
      description: '已完成订单的成交金额合计',
      entity: 'orders',
      agg: 'sum',
      property: 'total_cents',
      scale: 0.01,
      unit: 'CNY',
      synonyms: ['订单金额', '营收'],
      where: [{ field: 'orders.status', op: 'eq', value: 'completed' }],
    },
    {
      name: 'order_count',
      label: '订单数',
      description: '包含已完成订单明细的去重订单数',
      entity: 'order_items',
      agg: 'count-distinct',
      property: 'order_id',
      synonyms: ['订单数', '订单量', '订单数量'],
      where: [{ field: 'orders.status', op: 'eq', value: 'completed' }],
    },
    {
      name: 'units_sold',
      label: '销量',
      description: '已完成订单的商品数量合计',
      entity: 'order_items',
      agg: 'sum',
      property: 'quantity',
      synonyms: ['销量', '销售数量'],
      where: [{ field: 'orders.status', op: 'eq', value: 'completed' }],
    },
    {
      name: 'customers_who_ordered',
      label: '下单客户数',
      description: '有已完成订单的去重客户数',
      entity: 'orders',
      agg: 'count-distinct',
      property: 'customer_id',
      synonyms: ['下单客户数', '成交客户数'],
      where: [{ field: 'orders.status', op: 'eq', value: 'completed' }],
    },
  ],
}

export const commerceCases: EvalCase[] = [
  {
    id: 'revenue-by-region',
    question: '2024年各区域的订单金额',
    expected: [
      { 'customers.region': '华东', revenue: 1381 },
      { 'customers.region': '华北', revenue: 226 },
      { 'customers.region': '华南', revenue: 387 },
    ],
  },
  {
    id: 'top-products-by-units',
    question: '2024年销量最高的3个商品',
    expected: [
      { 'products.name': '无线鼠标', units_sold: 5 },
      { 'products.name': '笔记本', units_sold: 4 },
      { 'products.name': '机械键盘', units_sold: 3 },
    ],
  },
  {
    id: 'order-count-by-category',
    question: '2024年各品类的订单数',
    expected: [
      { 'products.category': '电子', order_count: 4 },
      { 'products.category': '食品', order_count: 2 },
      { 'products.category': '办公', order_count: 4 },
    ],
  },
  {
    id: 'order-volume-by-category',
    question: '2024年各品类的订单量',
    expected: [
      { 'products.category': '电子', order_count: 4 },
      { 'products.category': '食品', order_count: 2 },
      { 'products.category': '办公', order_count: 4 },
    ],
  },
  {
    id: 'ordering-customers',
    question: '2024年下单客户数',
    expected: [{ customers_who_ordered: 5 }],
  },
  {
    id: 'revenue-east-china',
    question: '2024年华东的订单金额',
    expected: [{ revenue: 1381 }],
  },
  {
    id: 'units-by-region',
    question: '2024年各区域的销量',
    expected: [
      { 'customers.region': '华东', units_sold: 8 },
      { 'customers.region': '华北', units_sold: 3 },
      { 'customers.region': '华南', units_sold: 3 },
    ],
  },
  {
    id: 'order-count-by-region',
    question: '2024年各区域的订单数',
    expected: [
      { 'customers.region': '华东', order_count: 4 },
      { 'customers.region': '华北', order_count: 2 },
      { 'customers.region': '华南', order_count: 1 },
    ],
  },
  {
    id: 'units-by-category',
    question: '2024年各品类的销量',
    expected: [
      { 'products.category': '电子', units_sold: 8 },
      { 'products.category': '食品', units_sold: 2 },
      { 'products.category': '办公', units_sold: 4 },
    ],
  },
  {
    id: 'total-revenue',
    question: '2024年全年的订单金额',
    expected: [{ revenue: 1994 }],
  },
  {
    id: 'sales-overview',
    question: '2024年各区域的销售额',
    expected: [
      { 'customers.region': '华东', revenue: 1381 },
      { 'customers.region': '华北', revenue: 226 },
      { 'customers.region': '华南', revenue: 387 },
    ],
  },
]
