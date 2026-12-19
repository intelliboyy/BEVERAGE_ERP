'use strict';
// Typed names: pick an existing customer by name, or create it from the typed name. Case and spaces do not make a new one.
const db = require('./db');
const crud = require('./crud');
const rbac = require('./rbac');
const { bad } = require('./core');

const squash = v => String(v ?? '').toLowerCase().replace(/\s+/g, '');
const sameCustomer = name => db.all('SELECT id, name FROM customers').find(c => squash(c.name) === squash(name)) || null;

function findOrCreateCustomer(ctx, body = {}) {
  rbac.require(ctx.user, 'sales.customers.create');
  const name = String(body.name || '').trim().replace(/\s+/g, ' ').slice(0, 120);
  if (!name) throw bad('Type the name of the customer');
  const found = sameCustomer(name);
  if (found) return { id: found.id, name: found.name, created: false };
  const input = { name };
  for (const key of ['city', 'state', 'country']) if (body[key]) input[key] = body[key];
  return { id: crud.create(ctx, 'customers', input).id, name, created: true };
}

module.exports = { findOrCreateCustomer, sameCustomer, squash };
