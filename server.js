require('dotenv').config();
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const bodyParser = require('body-parser');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const multer = require('multer');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { Low, JSONFileSync } = require('lowdb');

// ==========================================
// CONFIGURACIÓN DE PASARELAS DE PAGO
// ==========================================
const hasRealStripeKey = Boolean(
  process.env.STRIPE_SECRET_KEY &&
  process.env.STRIPE_SECRET_KEY.startsWith('sk_') &&
  !process.env.STRIPE_SECRET_KEY.includes('demo') &&
  !process.env.STRIPE_SECRET_KEY.includes('REEMPLAZAR')
);

let stripeClient = null;
if (hasRealStripeKey) {
  try {
    stripeClient = require('stripe')(process.env.STRIPE_SECRET_KEY);
  } catch (err) {
    console.warn('Stripe no inicializado:', err.message);
  }
}

const hasRealPayPalKeys = Boolean(
  process.env.PAYPAL_CLIENT_ID &&
  process.env.PAYPAL_CLIENT_SECRET &&
  !process.env.PAYPAL_CLIENT_ID.includes('demo') &&
  !process.env.PAYPAL_CLIENT_ID.includes('REEMPLAZAR')
);

const PAYPAL_BASE_URL = process.env.PAYPAL_MODE === 'live'
  ? 'https://api-m.paypal.com'
  : 'https://api-m.sandbox.paypal.com';

async function getPayPalAccessToken() {
  const auth = Buffer.from(`${process.env.PAYPAL_CLIENT_ID}:${process.env.PAYPAL_CLIENT_SECRET}`).toString('base64');
  const res = await fetch(`${PAYPAL_BASE_URL}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      'Authorization': `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: 'grant_type=client_credentials'
  });
  if (!res.ok) throw new Error('Error autenticando con PayPal');
  const data = await res.json();
  return data.access_token;
}

const app = express();
const DEFAULT_PORT = process.env.PORT || 3000;
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'mvpbats2026';

// ==========================================
// CIBERSEGURIDAD Y PROTECCIÓN
// ==========================================
app.set('trust proxy', 1); // Necesario para Render / Cloudflare
app.disable('x-powered-by');

// 1. Helmet: Cabeceras HTTP seguras (XSS, Clickjacking, Sniffing)
app.use(helmet({
  contentSecurityPolicy: false, // Permite CDNs de Tailwind, FontAwesome y Swiper
  crossOriginEmbedderPolicy: false
}));

// 2. Rate Limiting contra fuerza bruta y card testing
const checkoutLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 25,
  standardHeaders: true,
  legacyHeaders: false,
  message: 'Demasiados intentos de pago desde esta IP. Espera unos minutos.'
});

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: 'Demasiados intentos de acceso al panel. Espera 15 minutos.'
});

const adminLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 150
});

// ==========================================
// BASE DE DATOS (LOWDB)
// ==========================================
const dbFile = path.join(__dirname, 'db.json');
const adapter = new JSONFileSync(dbFile);
const db = new Low(adapter);

const DEFAULT_SETTINGS = {
  localShippingCost: 120,
  nationalShippingCost: 220,
  storeAddress: 'Tienda Matriz MVP Bats (Consultar horario)'
};

async function initDB() {
  await db.read();
  if (!db.data) {
    db.data = {
      products: [],
      orders: [],
      pendingOrders: [],
      settings: { ...DEFAULT_SETTINGS },
      owner: {
        storeName: 'MVP Bats',
        email: 'contacto@mvpbats.com'
      }
    };
    await db.write();
  } else {
    db.data.products = db.data.products || [];
    db.data.orders = db.data.orders || [];
    db.data.pendingOrders = db.data.pendingOrders || [];
    db.data.settings = { ...DEFAULT_SETTINGS, ...(db.data.settings || {}) };
    db.data.owner = db.data.owner || { storeName: 'MVP Bats', email: 'contacto@mvpbats.com' };
    await db.write();
  }
}
initDB();

// Configuración de vistas y estáticos
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

app.use(cors({ origin: false }));
app.use(cookieParser());

// Webhook de Stripe requiere body raw antes de json()
app.post('/webhook/stripe', express.raw({ type: 'application/json' }), async (req, res) => {
  if (!stripeClient || !process.env.STRIPE_WEBHOOK_SECRET) {
    return res.status(400).send('Webhook no configurado');
  }
  const sig = req.headers['stripe-signature'];
  let event;
  try {
    event = stripeClient.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    if (session.payment_status === 'paid' && session.metadata?.orderId) {
      await finalizePaidOrder(session.metadata.orderId, session.id);
    }
  }
  res.json({ received: true });
});

app.use(bodyParser.urlencoded({ extended: true, limit: '200kb' }));
app.use(bodyParser.json({ limit: '200kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Carpeta de uploads segura
const uploadsDir = path.join(__dirname, 'public', 'uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

const ALLOWED_IMAGE_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const ALLOWED_IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadsDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `mvp-${Date.now()}-${Math.round(Math.random() * 1E6)}${ext}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ALLOWED_IMAGE_MIME.has(file.mimetype) && ALLOWED_IMAGE_EXT.has(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Formato de archivo no permitido. Solo imágenes JPG, PNG, WEBP o GIF.'));
    }
  }
});

// ==========================================
// HELPERS DE SEGURIDAD Y SESIÓN ADMIN
// ==========================================
function signValue(value) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(value).digest('hex');
}

function createAdminToken() {
  const payload = `owner:${Date.now()}`;
  return `${payload}.${signValue(payload)}`;
}

function verifyAdminToken(token) {
  if (!token || typeof token !== 'string') return false;
  const lastDot = token.lastIndexOf('.');
  if (lastDot === -1) return false;
  const payload = token.slice(0, lastDot);
  const sig = token.slice(lastDot + 1);
  const expectedSig = signValue(payload);
  if (sig.length !== expectedSig.length) return false;
  return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expectedSig));
}

function requireAdmin(req, res, next) {
  const token = req.cookies?.mvp_admin_auth;
  if (verifyAdminToken(token)) {
    return next();
  }
  return res.redirect('/admin/login');
}

function sanitizeImageUrl(url) {
  if (!url || typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (trimmed.startsWith('/uploads/') || trimmed.startsWith('/images/')) return trimmed;
  if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) return trimmed;
  return '';
}

function getCart(req) {
  try {
    if (req.cookies && req.cookies.shop_cart) {
      const parsed = JSON.parse(req.cookies.shop_cart);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (e) {}
  return [];
}

function saveCart(res, cart) {
  res.cookie('shop_cart', JSON.stringify(cart), {
    maxAge: 7 * 24 * 60 * 60 * 1000,
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production'
  });
}

// Reconstruye el carrito con precios autorizados directamente desde el servidor (evita manipulación de precios)
function hydrateVerifiedCart(rawCart, products) {
  const verified = [];
  for (const item of rawCart) {
    const qty = Math.max(1, Math.min(20, parseInt(item.quantity, 10) || 1));
    if (item.isCustom) {
      const isBat = item.category === 'bats';
      verified.push({
        id: item.id,
        isCustom: true,
        title: isBat ? 'Bat de Madera MVP Hecho a Medida' : 'Guante Kip Pro MVP Hecho a Medida',
        price: isBat ? 4200 : 5800,
        image: isBat
          ? 'https://images.unsplash.com/photo-1546519638-68e109498ffc?auto=format&fit=crop&w=700&q=80'
          : 'https://images.unsplash.com/photo-1516826957135-700dedea698c?auto=format&fit=crop&w=700&q=80',
        category: isBat ? 'bats' : 'gloves',
        variant: String(item.variant || 'Personalización Oficial 3D').slice(0, 140),
        customNotes: item.customNotes ? String(item.customNotes).slice(0, 40) : null,
        quantity: qty
      });
    } else {
      const dbProd = products.find(p => p.id === item.id);
      if (dbProd) {
        verified.push({
          id: dbProd.id,
          isCustom: false,
          title: dbProd.title,
          price: Number(dbProd.price) || 0,
          image: dbProd.image,
          category: dbProd.category,
          variant: String(item.variant || 'Estándar').slice(0, 140),
          customNotes: item.customNotes ? String(item.customNotes).slice(0, 40) : null,
          quantity: qty
        });
      }
    }
  }
  return verified;
}

async function finalizePaidOrder(orderId, gatewayRef) {
  await db.read();
  const pendingIdx = (db.data.pendingOrders || []).findIndex(o => o.id === orderId);
  const alreadySaved = (db.data.orders || []).find(o => o.id === orderId);

  if (alreadySaved) return alreadySaved;
  if (pendingIdx === -1) return null;

  const order = db.data.pendingOrders[pendingIdx];
  db.data.pendingOrders.splice(pendingIdx, 1);

  order.paymentStatus = 'PAGADO';
  order.gatewayReference = gatewayRef || order.gatewayReference;
  order.paidAt = new Date().toISOString();
  order.status = order.deliveryMethod === 'pickup'
    ? 'Pagado - Listo para Pick-up en Tienda'
    : 'Pagado - Envío Pendiente de Despacho';

  // Descontar inventario
  for (const item of order.items || []) {
    if (!item.isCustom) {
      const prod = (db.data.products || []).find(p => p.id === item.id);
      if (prod && typeof prod.inStock === 'number') {
        prod.inStock = Math.max(0, prod.inStock - (item.quantity || 1));
      }
    }
  }

  db.data.orders = db.data.orders || [];
  db.data.orders.unshift(order);
  await db.write();
  return order;
}

// ==========================================
// RUTAS TIENDA PÚBLICA (CLIENTE)
// ==========================================

app.get('/', async (req, res) => {
  await db.read();
  const products = db.data.products || [];
  const cart = hydrateVerifiedCart(getCart(req), products);

  const bats = products.filter(p => p.category === 'bats');
  const gloves = products.filter(p => p.category === 'gloves');
  const glovelets = products.filter(p => p.category === 'glovelets');
  const grips = products.filter(p => p.category === 'grips');

  res.render('index', {
    pageTitle: 'MVP Bats | Bates de Madera Artesanales, Guantes & Accesorios',
    products,
    bats,
    gloves,
    glovelets,
    grips,
    cart,
    isAdmin: verifyAdminToken(req.cookies?.mvp_admin_auth)
  });
});

app.get('/categoria/:slug', async (req, res) => {
  await db.read();
  const slug = req.params.slug;
  const allProducts = db.data.products || [];
  const products = slug === 'todos' ? allProducts : allProducts.filter(p => p.category === slug);
  const cart = hydrateVerifiedCart(getCart(req), allProducts);

  const categoryNames = {
    bats: 'Bates de Madera & BBCOR Profesionales',
    gloves: 'Guantes y Mascotas Kip Leather',
    glovelets: 'Guanteletas de Bateo Cabretta',
    grips: 'Cintas Grip DSP & Resinas',
    todos: 'Todos los Artículos'
  };

  res.render('category', {
    pageTitle: `${categoryNames[slug] || 'Colección'} | MVP Bats`,
    categorySlug: slug,
    categoryName: categoryNames[slug] || slug.toUpperCase(),
    products,
    cart
  });
});

app.get('/producto/:id', async (req, res) => {
  await db.read();
  const allProducts = db.data.products || [];
  const product = allProducts.find(p => p.id === req.params.id);
  if (!product) return res.status(404).send('Producto no encontrado');

  const related = allProducts
    .filter(p => p.category === product.category && p.id !== product.id)
    .slice(0, 4);

  const cart = hydrateVerifiedCart(getCart(req), allProducts);
  const settings = db.data.settings || DEFAULT_SETTINGS;

  res.render('product', {
    pageTitle: `${product.title} | MVP Bats`,
    product,
    related,
    cart,
    settings
  });
});

app.get('/personalizador', async (req, res) => {
  await db.read();
  const cart = hydrateVerifiedCart(getCart(req), db.data.products || []);
  res.render('customizer', {
    pageTitle: 'Personalizador Oficial 3D de Guantes y Bats | MVP Bats',
    cart
  });
});

app.get('/carrito', async (req, res) => {
  await db.read();
  const cart = hydrateVerifiedCart(getCart(req), db.data.products || []);
  const total = cart.reduce((sum, item) => sum + (item.price * (item.quantity || 1)), 0);

  res.render('cart', {
    pageTitle: 'Tu Carrito de Compras | MVP Bats',
    cart,
    total,
    settings: db.data.settings || DEFAULT_SETTINGS
  });
});

app.post('/carrito/agregar', async (req, res) => {
  await db.read();
  const { productId, variant, quantity, customNotes } = req.body;
  const allProducts = db.data.products || [];
  const product = allProducts.find(p => p.id === productId);

  const cart = hydrateVerifiedCart(getCart(req), allProducts);
  const qty = Math.max(1, Math.min(20, parseInt(quantity, 10) || 1));

  if (product) {
    const cleanVariant = String(variant || 'Estándar').slice(0, 140);
    const cleanNotes = product.customizable && customNotes ? String(customNotes).slice(0, 40) : null;
    const existingIndex = cart.findIndex(item => item.id === productId && item.variant === cleanVariant && item.customNotes === cleanNotes);
    if (existingIndex > -1) {
      cart[existingIndex].quantity = Math.min(20, (cart[existingIndex].quantity || 1) + qty);
    } else {
      cart.push({
        id: product.id,
        isCustom: false,
        title: product.title,
        price: Number(product.price) || 0,
        image: product.image,
        category: product.category,
        variant: cleanVariant,
        customNotes: cleanNotes,
        quantity: qty
      });
    }
    saveCart(res, cart);
  } else if (productId === 'custom-bat' || productId === 'custom-glove' || productId === 'bat-01' || productId === 'glove-01') {
    const isBat = productId === 'custom-bat' || productId === 'bat-01';
    cart.push({
      id: `custom-${Date.now()}`,
      isCustom: true,
      title: isBat ? 'Bat de Madera MVP Hecho a Medida' : 'Guante Kip Pro MVP Hecho a Medida',
      price: isBat ? 4200 : 5800,
      image: isBat
        ? 'https://images.unsplash.com/photo-1546519638-68e109498ffc?auto=format&fit=crop&w=700&q=80'
        : 'https://images.unsplash.com/photo-1516826957135-700dedea698c?auto=format&fit=crop&w=700&q=80',
      category: isBat ? 'bats' : 'gloves',
      variant: String(variant || 'Personalización Oficial 3D').slice(0, 140),
      customNotes: customNotes ? String(customNotes).slice(0, 40) : null,
      quantity: 1
    });
    saveCart(res, cart);
  }

  res.redirect('/carrito');
});

app.post('/carrito/eliminar', async (req, res) => {
  await db.read();
  const { index } = req.body;
  let cart = hydrateVerifiedCart(getCart(req), db.data.products || []);
  const idx = parseInt(index, 10);
  if (!isNaN(idx) && idx >= 0 && idx < cart.length) {
    cart.splice(idx, 1);
    saveCart(res, cart);
  }
  res.redirect('/carrito');
});

// ==========================================
// CHECKOUT Y PAGOS OBLIGATORIOS EN LÍNEA
// ==========================================
app.get('/checkout', async (req, res) => {
  await db.read();
  const cart = hydrateVerifiedCart(getCart(req), db.data.products || []);
  if (cart.length === 0) {
    return res.redirect('/carrito');
  }

  const subtotal = cart.reduce((sum, item) => sum + (item.price * (item.quantity || 1)), 0);
  const settings = db.data.settings || DEFAULT_SETTINGS;

  res.render('checkout', {
    pageTitle: 'Pago Seguro en Línea | MVP Bats',
    cart,
    subtotal,
    settings,
    stripeReady: Boolean(stripeClient),
    paypalReady: hasRealPayPalKeys,
    errorMessage: req.query.error || null
  });
});

app.post('/checkout/procesar', checkoutLimiter, async (req, res) => {
  await db.read();
  const cart = hydrateVerifiedCart(getCart(req), db.data.products || []);
  if (cart.length === 0) return res.redirect('/carrito');

  const {
    fullName, email, phone,
    deliveryType, pickupStore,
    street, city, state, zipCode,
    paymentMethod,
    wantsInvoice, rfc, razonSocial, regimenFiscal, usoCfdi
  } = req.body;

  // Bloqueo estricto: NO se permite apartar/reservar sin pago en línea
  if (paymentMethod !== 'stripe' && paymentMethod !== 'paypal') {
    return res.redirect('/checkout?error=' + encodeURIComponent('Debes realizar el pago en línea (Tarjeta o PayPal) para confirmar tu pedido. No se permiten apartados sin pago.'));
  }

  if (!fullName || !email || !phone) {
    return res.redirect('/checkout?error=' + encodeURIComponent('Completa tus datos de contacto obligatorios.'));
  }

  const settings = db.data.settings || DEFAULT_SETTINGS;
  const subtotal = cart.reduce((sum, item) => sum + (item.price * (item.quantity || 1)), 0);

  let shippingCost = 0;
  let shippingLabel = 'Pick-Up en Tienda (Gratis)';
  if (deliveryType === 'local') {
    shippingCost = Number(settings.localShippingCost) || 120;
    shippingLabel = 'Envío Local (Misma Ciudad)';
  } else if (deliveryType === 'national') {
    shippingCost = Number(settings.nationalShippingCost) || 220;
    shippingLabel = 'Envío Foráneo Nacional';
  } else if (deliveryType !== 'pickup') {
    return res.redirect('/checkout?error=' + encodeURIComponent('Selecciona un método de entrega válido.'));
  }

  const total = subtotal + shippingCost;
  const orderId = `MVP-${Math.floor(10000 + Math.random() * 90000)}`;

  const pendingOrder = {
    id: orderId,
    created: new Date().toISOString(),
    customer: {
      name: String(fullName).trim(),
      email: String(email).trim(),
      phone: String(phone).trim(),
      address: deliveryType === 'pickup'
        ? `Recoger en: ${pickupStore || settings.storeAddress}`
        : `${street || ''}, ${city || ''}, ${state || ''}, C.P. ${zipCode || ''}`
    },
    deliveryMethod: deliveryType,
    pickupStore: deliveryType === 'pickup' ? (pickupStore || settings.storeAddress) : null,
    shippingProvider: shippingLabel,
    trackingNumber: null, // Se asigna manualmente después por el Owner cuando se despache
    paymentMethod: paymentMethod === 'stripe' ? 'Tarjeta Bancaria (Stripe 3DS)' : 'PayPal Checkout',
    paymentStatus: 'PENDIENTE_DE_PAGO',
    fraudStatus: paymentMethod === 'stripe' ? 'Verificado por Stripe Radar & 3D Secure' : 'Protección PayPal',
    billingRequested: wantsInvoice === 'on' || wantsInvoice === 'true',
    billingData: (wantsInvoice === 'on' || wantsInvoice === 'true') ? {
      rfc: String(rfc || '').toUpperCase().trim(),
      razonSocial: String(razonSocial || '').trim(),
      regimenFiscal,
      usoCfdi
    } : null,
    items: cart,
    subtotal,
    shippingCost,
    total,
    status: 'Esperando Confirmación de Pago'
  };

  const domain = req.headers.host;
  const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const baseUrl = `${protocol}://${domain}`;

  // 1. PAGO CON TARJETA (STRIPE CHECKOUT + 3DS)
  if (paymentMethod === 'stripe') {
    if (!stripeClient) {
      return res.redirect('/checkout?error=' + encodeURIComponent('La pasarela de tarjetas Stripe aún no tiene claves activas en el servidor (.env). Configura STRIPE_SECRET_KEY para cobrar en línea; no se reservó ningún producto.'));
    }

    try {
      const lineItems = cart.map(item => ({
        price_data: {
          currency: 'mxn',
          product_data: {
            name: `${item.title} (${item.variant || 'Estándar'})`,
            images: item.image && item.image.startsWith('https://') ? [item.image] : []
          },
          unit_amount: Math.round(item.price * 100)
        },
        quantity: item.quantity || 1
      }));

      if (shippingCost > 0) {
        lineItems.push({
          price_data: {
            currency: 'mxn',
            product_data: { name: shippingLabel },
            unit_amount: Math.round(shippingCost * 100)
          },
          quantity: 1
        });
      }

      const session = await stripeClient.checkout.sessions.create({
        payment_method_types: ['card'],
        payment_method_options: {
          card: {
            request_three_d_secure: 'automatic'
          }
        },
        line_items: lineItems,
        mode: 'payment',
        customer_email: pendingOrder.customer.email,
        success_url: `${baseUrl}/checkout/stripe-success?session_id={CHECKOUT_SESSION_ID}&order_id=${orderId}`,
        cancel_url: `${baseUrl}/checkout?error=` + encodeURIComponent('Pago cancelado. Tu pedido no fue reservado.'),
        metadata: {
          orderId,
          deliveryType
        }
      });

      db.data.pendingOrders = db.data.pendingOrders || [];
      db.data.pendingOrders.push(pendingOrder);
      await db.write();

      return res.redirect(303, session.url);
    } catch (stripeErr) {
      console.error('Error Stripe Checkout:', stripeErr.message);
      return res.redirect('/checkout?error=' + encodeURIComponent('No se pudo iniciar el cobro con Stripe. Verifica tus claves o intenta de nuevo.'));
    }
  }

  // 2. PAGO CON PAYPAL (ORDERS API v2)
  if (paymentMethod === 'paypal') {
    if (!hasRealPayPalKeys) {
      return res.redirect('/checkout?error=' + encodeURIComponent('La pasarela de PayPal aún no tiene credenciales activas en el servidor (.env). Configura PAYPAL_CLIENT_ID y PAYPAL_CLIENT_SECRET; no se reservó ningún producto.'));
    }

    try {
      const accessToken = await getPayPalAccessToken();
      const ppRes = await fetch(`${PAYPAL_BASE_URL}/v2/checkout/orders`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          intent: 'CAPTURE',
          purchase_units: [{
            reference_id: orderId,
            description: `Compra en MVP Bats (${shippingLabel})`,
            amount: {
              currency_code: 'MXN',
              value: total.toFixed(2)
            }
          }],
          application_context: {
            brand_name: 'MVP Bats',
            landing_page: 'BILLING',
            user_action: 'PAY_NOW',
            return_url: `${baseUrl}/checkout/paypal-success?order_id=${orderId}`,
            cancel_url: `${baseUrl}/checkout?error=` + encodeURIComponent('Pago en PayPal cancelado. Tu pedido no fue reservado.')
          }
        })
      });

      const ppData = await ppRes.json();
      const approveLink = ppData.links?.find(l => l.rel === 'approve')?.href;
      if (!ppRes.ok || !approveLink) {
        throw new Error(ppData.message || 'No se pudo generar enlace de PayPal');
      }

      db.data.pendingOrders = db.data.pendingOrders || [];
      db.data.pendingOrders.push(pendingOrder);
      await db.write();

      return res.redirect(303, approveLink);
    } catch (ppErr) {
      console.error('Error PayPal:', ppErr.message);
      return res.redirect('/checkout?error=' + encodeURIComponent('Error al conectar con PayPal. Verifica las credenciales e intenta nuevamente.'));
    }
  }
});

// Verificación real de pago Stripe (NUNCA confirma si payment_status !== 'paid')
app.get('/checkout/stripe-success', async (req, res) => {
  const { session_id, order_id } = req.query;
  if (!stripeClient || !session_id || !order_id) {
    return res.redirect('/checkout?error=' + encodeURIComponent('No se pudo verificar el pago.'));
  }

  try {
    const session = await stripeClient.checkout.sessions.retrieve(session_id);
    if (session.payment_status === 'paid' && session.metadata?.orderId === order_id) {
      const confirmedOrder = await finalizePaidOrder(order_id, session.payment_intent || session.id);
      if (confirmedOrder) {
        saveCart(res, []);
        return res.render('order-success', {
          pageTitle: `¡Pago Confirmado ${confirmedOrder.id}! | MVP Bats`,
          order: confirmedOrder
        });
      }
    }
    return res.redirect('/checkout?error=' + encodeURIComponent('El pago aún no ha sido aprobado por el banco.'));
  } catch (err) {
    console.error('Error verificando Stripe session:', err.message);
    return res.redirect('/checkout?error=' + encodeURIComponent('Error verificando tu pago con Stripe.'));
  }
});

// Captura real de pago PayPal
app.get('/checkout/paypal-success', async (req, res) => {
  const { token, order_id } = req.query;
  if (!hasRealPayPalKeys || !token || !order_id) {
    return res.redirect('/checkout?error=' + encodeURIComponent('No se pudo verificar el pago de PayPal.'));
  }

  try {
    const accessToken = await getPayPalAccessToken();
    const capRes = await fetch(`${PAYPAL_BASE_URL}/v2/checkout/orders/${encodeURIComponent(token)}/capture`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      }
    });
    const capData = await capRes.json();

    if (capRes.ok && capData.status === 'COMPLETED') {
      const confirmedOrder = await finalizePaidOrder(order_id, capData.id);
      if (confirmedOrder) {
        saveCart(res, []);
        return res.render('order-success', {
          pageTitle: `¡Pago PayPal Confirmado ${confirmedOrder.id}! | MVP Bats`,
          order: confirmedOrder
        });
      }
    }
    return res.redirect('/checkout?error=' + encodeURIComponent('El pago en PayPal no fue completado.'));
  } catch (err) {
    console.error('Error capturando PayPal:', err.message);
    return res.redirect('/checkout?error=' + encodeURIComponent('Error procesando confirmación de PayPal.'));
  }
});

// ==========================================
// APARTADO DEL DUEÑO / OWNER / ADMIN (PROTEGIDO)
// ==========================================
app.get(['/admin/login', '/vendedor/login'], (req, res) => {
  if (verifyAdminToken(req.cookies?.mvp_admin_auth)) {
    return res.redirect('/admin');
  }
  res.render('admin-login', {
    pageTitle: 'Acceso Owner / Admin | MVP Bats',
    error: req.query.error || null
  });
});

app.post('/admin/login', loginLimiter, (req, res) => {
  const { password } = req.body;
  const provided = String(password || '');
  const expected = String(ADMIN_PASSWORD);

  const bufA = Buffer.from(provided);
  const bufB = Buffer.from(expected);

  if (bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB)) {
    const token = createAdminToken();
    res.cookie('mvp_admin_auth', token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      maxAge: 24 * 60 * 60 * 1000
    });
    return res.redirect('/admin');
  }

  return res.redirect('/admin/login?error=' + encodeURIComponent('Contraseña incorrecta. Intenta nuevamente.'));
});

app.post('/admin/logout', (req, res) => {
  res.clearCookie('mvp_admin_auth');
  res.redirect('/');
});

app.get(['/admin', '/owner', '/vendedor/dashboard'], adminLimiter, requireAdmin, async (req, res) => {
  await db.read();
  const products = db.data.products || [];
  const orders = db.data.orders || [];
  const owner = db.data.owner || { storeName: 'MVP Bats' };
  const settings = db.data.settings || DEFAULT_SETTINGS;

  const totalSales = orders.reduce((sum, o) => sum + (o.total || 0), 0);

  res.render('owner-dashboard', {
    pageTitle: 'Panel de Control del Owner / Administrador | MVP Bats',
    owner,
    products,
    orders,
    totalSales,
    settings,
    stripeReady: Boolean(stripeClient),
    paypalReady: hasRealPayPalKeys,
    msg: req.query.msg || null
  });
});

// Guardar configuración de envíos locales/foráneos
app.post('/admin/configuracion', adminLimiter, requireAdmin, async (req, res) => {
  await db.read();
  const { localShippingCost, nationalShippingCost, storeAddress } = req.body;
  db.data.settings = {
    localShippingCost: Math.max(0, parseFloat(localShippingCost) || 0),
    nationalShippingCost: Math.max(0, parseFloat(nationalShippingCost) || 0),
    storeAddress: String(storeAddress || DEFAULT_SETTINGS.storeAddress).trim()
  };
  await db.write();
  res.redirect('/admin?msg=config');
});

// Crear Producto (Owner)
app.post(['/admin/producto/crear', '/vendedor/producto/nuevo'], adminLimiter, requireAdmin, upload.single('imageFile'), async (req, res) => {
  await db.read();
  const {
    title, category, price, inStock, badge,
    lengths, drops, finishes, hands,
    description, imageUrl, customizable
  } = req.body;

  let finalImage = sanitizeImageUrl(imageUrl);
  if (req.file) {
    finalImage = `/uploads/${req.file.filename}`;
  } else if (!finalImage) {
    const categoryDefaults = {
      bats: 'https://images.unsplash.com/photo-1593341646782-e0b495cff86d?auto=format&fit=crop&w=800&q=80',
      gloves: 'https://images.unsplash.com/photo-1516826957135-700dedea698c?auto=format&fit=crop&w=800&q=80',
      glovelets: 'https://images.unsplash.com/photo-1589487391730-58f20eb2c308?auto=format&fit=crop&w=800&q=80',
      grips: 'https://images.unsplash.com/photo-1519766304817-4f37bda74a29?auto=format&fit=crop&w=800&q=80'
    };
    finalImage = categoryDefaults[category] || categoryDefaults.bats;
  }

  const splitClean = (val) => (val && String(val).trim())
    ? String(val).split(',').map(s => s.trim()).filter(Boolean)
    : null;

  const variants = {};
  const parsedLengths = splitClean(lengths);
  const parsedDrops = splitClean(drops);
  const parsedFinishes = splitClean(finishes);
  const parsedHands = splitClean(hands);

  if (category === 'bats') {
    variants.lengths = parsedLengths || ['32"', '33"', '34"'];
    if (parsedDrops) variants.drops = parsedDrops;
    if (parsedFinishes) variants.finishes = parsedFinishes;
  } else {
    variants.sizes = parsedLengths || ['Estándar'];
    if (parsedHands) variants.hands = parsedHands;
    if (parsedFinishes) variants.finishes = parsedFinishes;
  }

  const newProduct = {
    id: `prod-${Date.now()}`,
    title: String(title || 'Producto MVP').trim(),
    category: ['bats', 'gloves', 'glovelets', 'grips'].includes(category) ? category : 'bats',
    price: Math.max(0, parseFloat(price) || 0),
    inStock: Math.max(0, parseInt(inStock, 10) || 10),
    badge: String(badge || 'PRO SERIES').trim(),
    rating: 5.0,
    reviewsCount: 1,
    description: String(description || 'Artículo fabricado para alto rendimiento en el diamante.').trim(),
    image: finalImage,
    secondaryImage: finalImage,
    variants,
    customizable: customizable === 'on' || customizable === 'true'
  };

  db.data.products = db.data.products || [];
  db.data.products.unshift(newProduct);
  await db.write();

  res.redirect('/admin?msg=creado');
});

// Eliminar Producto (Owner)
app.post('/admin/producto/eliminar', adminLimiter, requireAdmin, async (req, res) => {
  await db.read();
  const { productId } = req.body;
  db.data.products = (db.data.products || []).filter(p => p.id !== productId);
  await db.write();
  res.redirect('/admin');
});

// Actualizar Estatus y Guía Manual de Pedido (Owner)
app.post('/admin/pedido/actualizar-estatus', adminLimiter, requireAdmin, async (req, res) => {
  await db.read();
  const { orderId, status, trackingNumber } = req.body;
  const order = (db.data.orders || []).find(o => o.id === orderId);
  if (order) {
    if (status) order.status = String(status);
    if (typeof trackingNumber === 'string' && trackingNumber.trim()) {
      order.trackingNumber = trackingNumber.trim();
    }
    await db.write();
  }
  res.redirect('/admin');
});

// Manejo de errores de carga de archivo Multer
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError || err?.message?.includes('Formato de archivo')) {
    return res.status(400).send(`Error al subir imagen: ${err.message} <a href="/admin">Volver</a>`);
  }
  next(err);
});

// Iniciar servidor
function startServer(port) {
  const server = app.listen(port, () => {
    console.log(`=======================================================`);
    console.log(`⚾ MVP BATS - TIENDA EN LÍNEA CORRIENDO`);
    console.log(`🌐 Tienda Pública:       http://localhost:${port}`);
    console.log(`👑 Panel Owner / Admin:  http://localhost:${port}/admin`);
    console.log(`🎨 Personalizador 3D:    http://localhost:${port}/personalizador`);
    console.log(`🛡️ Ciberseguridad:       Helmet + Rate-Limit + HMAC Auth`);
    console.log(`=======================================================`);
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.log(`Puerto ${port} ocupado, intentando en ${port + 1}...`);
      startServer(port + 1);
    } else {
      console.error('Error al arrancar servidor:', err);
    }
  });
}

startServer(DEFAULT_PORT);
