const mongoose = require('mongoose');

const invoiceSchema = new mongoose.Schema({
  invoiceNumber: {
    type: String,
    required: true,
  },
  date: {
    type: Date,
    default: Date.now,
  },
  dueDate: {
    type: Date,
  },
  amount: {
    type: Number,
    required: true,
    default: 0,
  },
  paidAmount: {
    type: Number,
    default: 0,
  },
  balance: {
    type: Number,
    required: true,
    default: 0,
  },
  status: {
    type: String,
    enum: ['Paid', 'Partial', 'Pending', 'Overdue'],
    default: 'Pending',
  },
});

const paymentSchema = new mongoose.Schema({
  paymentId: {
    type: String,
    required: true,
  },
  date: {
    type: Date,
    default: Date.now,
  },
  amount: {
    type: Number,
    required: true,
    default: 0,
  },
  method: {
    type: String,
    enum: ['UPI', 'Card', 'NetBanking', 'NEFT', 'RTGS', 'Bank Transfer', 'Cheque', 'Cash'],
    default: 'UPI',
  },
  status: {
    type: String,
    enum: ['Cleared', 'Pending Verification', 'In Clearing', 'Bounced', 'Rejected'],
    default: 'Cleared',
  },
  transactionRef: {
    type: String,
    trim: true,
  },
  bankName: {
    type: String,
    trim: true,
    default: '',
  },
  ifscCode: {
    type: String,
    trim: true,
    default: '',
  },
  chequeDate: {
    type: Date,
  },
  isPdc: {
    type: Boolean,
    default: false,
  },
  invoiceNumber: {
    type: String,
    trim: true,
    default: '',
  },
  proofUrl: {
    type: String,
    trim: true,
    default: '',
  },
  submittedBy: {
    type: String,
    enum: ['retailer', 'admin', 'gateway'],
    default: 'retailer',
  },
  verifiedBy: {
    type: String,
    trim: true,
    default: '',
  },
  verifiedAt: {
    type: Date,
  },
  rejectionReason: {
    type: String,
    trim: true,
    default: '',
  },
  bounceFee: {
    type: Number,
    default: 0,
  },
  appliedToInvoices: {
    type: Boolean,
    default: true,
  },
  notes: {
    type: String,
    trim: true,
  },
});

const ledgerSchema = new mongoose.Schema(
  {
    retailerMobile: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      validate: {
        validator: function(v) {
          return /^\d{10}$/.test(v);
        },
        message: props => `${props.value} is not a valid 10-digit mobile number!`
      }
    },
    shopName: {
      type: String,
      required: true,
      trim: true,
    },
    email: {
      type: String,
      trim: true,
    },
    gstin: {
      type: String,
      trim: true,
    },
    totalBilled: {
      type: Number,
      default: 0,
    },
    totalPaid: {
      type: Number,
      default: 0,
    },
    outstandingBalance: {
      type: Number,
      default: 0,
    },
    creditLimit: {
      type: Number,
      default: 100000,
    },
    isBillingHold: {
      type: Boolean,
      default: false,
    },
    holdReason: {
      type: String,
      trim: true,
      default: '',
    },
    invoices: [invoiceSchema],
    payments: [paymentSchema],
  },
  {
    timestamps: true,
  }
);

ledgerSchema.index({ createdAt: -1 });
ledgerSchema.index({ 'payments.status': 1 });

module.exports = mongoose.model('Ledger', ledgerSchema);
