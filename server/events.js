'use strict';
// Domain events. Business modules emit; the integration hub subscribes. Neither knows the other.
const listeners = [];
module.exports = {
  EVENTS: [
    'customers.created', 'sales_orders.confirmed', 'invoices.created', 'payments.recorded', 'purchase_orders.approved',
    'purchase_orders.received', 'work_orders.completed', 'lots.released', 'leave_requests.approved', 'payroll_runs.approved'
  ],
  on: fn => listeners.push(fn),
  emit: (name, data) => listeners.forEach(fn => fn(name, data))
};
