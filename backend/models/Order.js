const mongoose = require('mongoose');

const orderItemSchema = new mongoose.Schema({
  product: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Product',
  },
  productName: {
    type: String,
    required: true,
  },
  company: {
    type: String,
  },
  form: {
    type: String,
  },
  boxes: {
    type: Number,
    required: true,
    default: 1,
  },
  unitsPerBox: {
    type: Number,
    required: true,
    default: 10,
  },
  totalUnits: {
    type: Number,
    required: true,
    default: 10,
  },
  unitPrice: {
    type: Number,
    required: true,
    default: 0,
  },
  gstRate: {
    type: Number,
    default: 12,
  },
  itemTotal: {
    type: Number,
    required: true,
    default: 0,
  },
  packing: {
    type: String,
    trim: true,
    default: '',
  },
  composition: {
    type: String,
    trim: true,
    default: '',
  },
  hsnCode: {
    type: String,
    trim: true,
    default: '3004',
  },
  scheme: {
    type: String,
    trim: true,
    default: '',
  },
  bonusUnits: {
    type: Number,
    default: 0,
  },
});

const orderSchema = new mongoose.Schema(
  {
    orderNumber: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
    shopName: {
      type: String,
      required: true,
      trim: true,
    },
    retailerMobile: {
      type: String,
      required: true,
      trim: true,
      validate: {
        validator: function(v) {
          return /^\d{10}$/.test(v);
        },
        message: props => `${props.value} is not a valid 10-digit mobile number!`
      }
    },
    retailerEmail: {
      type: String,
      trim: true,
    },
    gstin: {
      type: String,
      trim: true,
    },
    drugLicense: {
      type: String,
      trim: true,
      default: '',
    },
    deliveryAddress: {
      type: String,
      trim: true,
      default: '',
    },
    city: {
      type: String,
      trim: true,
      default: '',
    },
    pincode: {
      type: String,
      trim: true,
      default: '',
    },
    deliveryMethod: {
      type: String,
      trim: true,
      default: 'Cold-Chain Wholesale Dispatch',
    },
    paymentMethod: {
      type: String,
      trim: true,
      default: 'Credit Terms (21 Days)',
    },
    paymentRef: {
      type: String,
      trim: true,
      default: '',
    },
    paidAmount: {
      type: Number,
      default: 0,
    },
    orderNotes: {
      type: String,
      trim: true,
      default: '',
    },
    destinationWhatsApp: {
      type: String,
      default: '9316566894',
      trim: true,
    },
    items: [orderItemSchema],
    subTotal: {
      type: Number,
      required: true,
      default: 0,
    },
    gstAmount: {
      type: Number,
      required: true,
      default: 0,
    },
    discountAmount: {
      type: Number,
      default: 0,
    },
    grandTotal: {
      type: Number,
      required: true,
      default: 0,
    },
    paymentStatus: {
      type: String,
      enum: ['Pending', 'Pending Verification', 'In Clearing', 'Partially Paid', 'Paid', 'Bounced', 'Rejected'],
      default: 'Pending',
    },
    paymentProofUrl: {
      type: String,
      trim: true,
      default: '',
    },
    orderStatus: {
      type: String,
      enum: ['Booked', 'Confirmed', 'Dispatched', 'Delivered', 'Cancelled'],
      default: 'Booked',
    },
    trackingId: {
      type: String,
      trim: true,
      default: '',
    },
    dispatchDetails: {
      mode: {
        type: String,
        enum: ['in_person', 'courier', 'transport', ''],
        default: '',
      },
      // Option 1: In Person
      personName: {
        type: String,
        trim: true,
        default: '',
      },
      contact: {
        type: String,
        trim: true,
        default: '',
      },
      // Option 2: Courier
      courierName: {
        type: String,
        trim: true,
        default: '',
      },
      trackingId: {
        type: String,
        trim: true,
        default: '',
      },
      // Option 3: Transport
      transportName: {
        type: String,
        trim: true,
        default: '',
      },
      biltyNo: {
        type: String,
        trim: true,
        default: '',
      },
      // Shared dispatch date & metadata
      dispatchDate: {
        type: String,
        trim: true,
        default: '',
      },
      dispatchedAt: {
        type: Date,
      },
      dispatchedBy: {
        type: String,
        trim: true,
        default: '',
      },
    },
  },
  {
    timestamps: true,
  }
);

orderSchema.index({ createdAt: -1 });
orderSchema.index({ orderStatus: 1 });
orderSchema.index({ paymentStatus: 1 });
orderSchema.index({ trackingId: 1 });
orderSchema.index({ 'dispatchDetails.trackingId': 1 });

module.exports = mongoose.model('Order', orderSchema);
