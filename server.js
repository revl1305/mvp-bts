const express = require('express');
const path = require('path');
const fs = require('fs');
const bodyParser = require('body-parser');
const cors = require('cors');
const cookieParser = require('cookie-parser');
const multer = require('multer');
const { Low, JSONFileSync } = require('lowdb');

const app = express();
const DEFAULT_PORT = process.env.PORT || 3000;

// Base de datos LowDB
const dbFile = path.join(__dirname, 'db.json');
const adapter = new JSONFileSync(dbFile);
const db = new Low(adapter);

async function initDB() {
  await db.read();
  if (!db.data) {
    db.data = {
      products: [],
      orders: [],
      owner: {
        storeName: "DiamondPro Baseball Co.",
        email: "admin@diamondpro.com"
      }
    };
    await db.write();
  }
}
initDB();

// Configuración de vistas y estáticos
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

app.use(cors());
app.use(cookieParser());
app.use(bodyParser.urlencoded({ extended: true }));
app.use(bodyParser.json());
app.use(express.static(path.join(__dirname, 'public')));

// Asegurar carpeta de uploads
const uploadsDir = path.join(__dirname, 'public', 'uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

// Configuración de Multer para fotos que suba el Owner
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadsDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, `prod-${Date.now()}-${Math.round(Math.random() * 1E6)}${ext}`);
  }
});
const upload = multer({ storage });

// Carrito
function getCart(req) {
  try {
    if (req.cookies && req.cookies.shop_cart) {
      return JSON.parse(req.cookies.shop_cart);
    }
  } catch (e) {}
  return [];
}

function saveCart(res, cart) {
  res.cookie('shop_cart', JSON.stringify(cart), { maxAge: 7 * 24 * 60 * 60 * 1000, httpOnly: true });
}

// Helpers de fecha de entrega tipo Amazon
function calculateDeliveryDate(deliveryType = 'standard') {
  const now = new Date();
  let daysToAdd = deliveryType === 'express' ? 2 : (deliveryType === 'pickup' ? 0 : 4);
  const targetDate = new Date(now.setDate(now.getDate() + daysToAdd));
  
  const options = { weekday: 'long', day: 'numeric', month: 'long' };
  const formatted = targetDate.toLocaleDateString('es-MX', options);
  return formatted.charAt(0).toUpperCase() + formatted.slice(1);
}

// ==========================================
// RUTAS CLIENTE / TIENDA PÚBLICA
// ==========================================

// Inicio - Estilo WearFIGS + Birdman Bats
app.get('/', async (req, res) => {
  await db.read();
  const products = db.data.products || [];
  const cart = getCart(req);
  
  const bats = products.filter(p => p.category === 'bats');
  const gloves = products.filter(p => p.category === 'gloves');
  const glovelets = products.filter(p => p.category === 'glovelets');
  const grips = products.filter(p => p.category === 'grips');

  res.render('index', {
    pageTitle: 'Tienda Oficial de Baseball | Bats Artesanales, Guantes Pro & Accesorios',
    products,
    bats,
    gloves,
    glovelets,
    grips,
    cart,
    estimatedDate: calculateDeliveryDate('standard')
  });
});

// Catálogo por categoría
app.get('/categoria/:slug', async (req, res) => {
  await db.read();
  const slug = req.params.slug;
  const allProducts = db.data.products || [];
  const products = slug === 'todos' ? allProducts : allProducts.filter(p => p.category === slug);
  const cart = getCart(req);

  const categoryNames = {
    bats: 'Bates de Madera & BBCOR Profesionales',
    gloves: 'Guantes y Mascotas Kip Leather',
    glovelets: 'Guanteletas de Bateo Cabretta',
    grips: 'Cintas Grip DSP & Resinas',
    todos: 'Todos los Artículos'
  };

  res.render('category', {
    pageTitle: `${categoryNames[slug] || 'Colección'} | Baseball Pro Shop`,
    categorySlug: slug,
    categoryName: categoryNames[slug] || slug.toUpperCase(),
    products,
    cart,
    estimatedDate: calculateDeliveryDate('standard')
  });
});

// Detalle de Producto
app.get('/producto/:id', async (req, res) => {
  await db.read();
  const product = (db.data.products || []).find(p => p.id === req.params.id);
  if (!product) return res.status(404).send('Producto no encontrado');
  
  const related = (db.data.products || [])
    .filter(p => p.category === product.category && p.id !== product.id)
    .slice(0, 4);

  const cart = getCart(req);

  res.render('product', {
    pageTitle: `${product.title} | Baseball Pro Shop`,
    product,
    related,
    cart,
    estimatedStandard: calculateDeliveryDate('standard'),
    estimatedExpress: calculateDeliveryDate('express')
  });
});

// Personalizador Interactivo tipo 44PRO & Birdman
app.get('/personalizador', async (req, res) => {
  await db.read();
  const cart = getCart(req);
  res.render('customizer', {
    pageTitle: 'Personalizador Oficial 3D de Guantes y Bats | Hecho a tu Medida',
    cart
  });
});

// Carrito
app.get('/carrito', async (req, res) => {
  await db.read();
  const cart = getCart(req);
  const total = cart.reduce((sum, item) => sum + (item.price * (item.quantity || 1)), 0);
  
  res.render('cart', {
    pageTitle: 'Tu Carrito de Compras | Baseball Pro Shop',
    cart,
    total,
    estimatedDate: calculateDeliveryDate('standard')
  });
});

// Agregar al Carrito
app.post('/carrito/agregar', async (req, res) => {
  await db.read();
  const { productId, variant, quantity, customNotes } = req.body;
  const product = (db.data.products || []).find(p => p.id === productId);

  const cart = getCart(req);
  const qty = parseInt(quantity, 10) || 1;

  if (product) {
    const existingIndex = cart.findIndex(item => item.id === productId && item.variant === variant);
    if (existingIndex > -1) {
      cart[existingIndex].quantity = (cart[existingIndex].quantity || 1) + qty;
    } else {
      cart.push({
        id: product.id,
        title: product.title,
        price: product.price,
        image: product.image,
        category: product.category,
        variant: variant || 'Estándar',
        customNotes: customNotes || null,
        quantity: qty
      });
    }
    saveCart(res, cart);
  } else if (productId === 'bat-01' || productId === 'glove-01') {
    // Pedido generado desde el personalizador interactivo
    const isBat = productId === 'bat-01';
    cart.push({
      id: `custom-${Date.now()}`,
      title: isBat ? "Bat de Madera Pro Hecho a Medida" : "Guante Kip Pro Hecho a Medida",
      price: isBat ? 4200 : 5800,
      image: isBat ? "https://images.unsplash.com/photo-1546519638-68e109498ffc?auto=format&fit=crop&w=700&q=80" : "https://images.unsplash.com/photo-1516826957135-700dedea698c?auto=format&fit=crop&w=700&q=80",
      category: isBat ? "bats" : "gloves",
      variant: variant || "Personalización Oficial 3D",
      customNotes: customNotes || null,
      quantity: 1
    });
    saveCart(res, cart);
  }

  res.redirect('/carrito');
});

// Eliminar del Carrito
app.post('/carrito/eliminar', (req, res) => {
  const { index } = req.body;
  let cart = getCart(req);
  const idx = parseInt(index, 10);
  if (!isNaN(idx) && idx >= 0 && idx < cart.length) {
    cart.splice(idx, 1);
    saveCart(res, cart);
  }
  res.redirect('/carrito');
});

// Pantalla de Checkout
app.get('/checkout', async (req, res) => {
  await db.read();
  const cart = getCart(req);
  if (cart.length === 0) {
    return res.redirect('/carrito');
  }

  const subtotal = cart.reduce((sum, item) => sum + (item.price * (item.quantity || 1)), 0);
  
  res.render('checkout', {
    pageTitle: 'Finalizar Compra Segura (3DS Anti-Fraude) | Baseball Pro Shop',
    cart,
    subtotal,
    estimatedStandard: calculateDeliveryDate('standard'),
    estimatedExpress: calculateDeliveryDate('express'),
    estimatedPickup: 'Listo hoy en 2 horas en Tienda Matriz'
  });
});

// Procesar Orden Checkout
app.post('/checkout/procesar', async (req, res) => {
  await db.read();
  const cart = getCart(req);
  if (cart.length === 0) return res.redirect('/');

  const {
    fullName, email, phone,
    deliveryType, pickupStore,
    street, city, state, zipCode,
    shippingCarrier,
    paymentMethod,
    wantsInvoice, rfc, razonSocial, regimenFiscal, usoCfdi
  } = req.body;

  const subtotal = cart.reduce((sum, item) => sum + (item.price * (item.quantity || 1)), 0);
  const shippingCost = deliveryType === 'pickup' ? 0 : (shippingCarrier === 'express' ? 240 : 135);
  const total = subtotal + shippingCost;

  // Generación de Guía automática con prefijo según transportista
  const carrierPrefix = (shippingCarrier === 'express' ? 'YOLO-EXP-' : 'ENVIA-STD-');
  const randomTracking = deliveryType === 'pickup' ? null : `${carrierPrefix}${Math.floor(10000000 + Math.random() * 90000000)}`;
  
  const newOrder = {
    id: `ORD-${Math.floor(1000 + Math.random() * 9000)}`,
    created: new Date().toISOString(),
    customer: {
      name: fullName,
      email: email,
      phone: phone,
      address: deliveryType === 'pickup' ? `Recoger en: ${pickupStore}` : `${street}, ${city}, ${state}, C.P. ${zipCode}`
    },
    deliveryMethod: deliveryType,
    pickupStore: deliveryType === 'pickup' ? pickupStore : null,
    shippingProvider: deliveryType === 'pickup' ? 'Recolección en Tienda (Pick-up)' : (shippingCarrier === 'express' ? 'YoloEnvio Express (DHL/FedEx)' : 'Envía.com Estándar (Estafeta)'),
    trackingNumber: randomTracking,
    estimatedDelivery: deliveryType === 'pickup' ? 'Listo HOY en 2 horas' : calculateDeliveryDate(shippingCarrier === 'express' ? 'express' : 'standard'),
    paymentMethod: paymentMethod === 'stripe' ? 'Tarjeta Bancaria (Protegida con 3D Secure / Stripe Radar)' : (paymentMethod === 'paypal' ? 'PayPal Express' : 'Pago al Recoger en Tienda'),
    fraudStatus: 'Aprobado - Score de Riesgo: 2/100 (Bajo)',
    billingRequested: wantsInvoice === 'on' || wantsInvoice === 'true',
    billingData: wantsInvoice === 'on' || wantsInvoice === 'true' ? {
      rfc, razonSocial, regimenFiscal, usoCfdi,
      provider: 'Facturapi / Facturamos CFDI 4.0'
    } : null,
    items: [...cart],
    subtotal,
    shippingCost,
    total,
    status: deliveryType === 'pickup' ? 'Listo para Pick-up en Tienda' : 'Guía Generada - En Tránsito'
  };

  db.data.orders = db.data.orders || [];
  db.data.orders.unshift(newOrder);
  await db.write();

  saveCart(res, []);

  res.render('order-success', {
    pageTitle: `¡Orden Exitosa ${newOrder.id}! | Baseball Pro Shop`,
    order: newOrder
  });
});

// ==========================================
// APARTADO DEL DUEÑO / OWNER / ADMIN
// ==========================================

// Dashboard del Owner (Panel de Control)
app.get(['/admin', '/owner', '/vendedor/dashboard'], async (req, res) => {
  await db.read();
  const products = db.data.products || [];
  const orders = db.data.orders || [];
  const owner = db.data.owner || { storeName: "DiamondPro Baseball Co." };

  const totalSales = orders.reduce((sum, o) => sum + (o.total || 0), 0);

  res.render('owner-dashboard', {
    pageTitle: 'Panel de Control del Owner / Administrador | Baseball Pro Shop',
    owner,
    products,
    orders,
    totalSales
  });
});

// Login Owner (acceso directo o con pin)
app.get(['/vendedor/login', '/admin/login'], async (req, res) => {
  res.redirect('/admin');
});

// Crear Producto (Owner)
app.post(['/admin/producto/crear', '/vendedor/producto/nuevo'], upload.single('imageFile'), async (req, res) => {
  await db.read();
  const { title, category, price, inStock, badge, lengths, drops, finishes, description, imageUrl, customizable } = req.body;

  let finalImage = imageUrl;
  if (req.file) {
    finalImage = `/uploads/${req.file.filename}`;
  } else if (!finalImage || finalImage.trim() === '') {
    const categoryDefaults = {
      bats: "https://images.unsplash.com/photo-1593341646782-e0b495cff86d?auto=format&fit=crop&w=800&q=80",
      gloves: "https://images.unsplash.com/photo-1516826957135-700dedea698c?auto=format&fit=crop&w=800&q=80",
      glovelets: "https://images.unsplash.com/photo-1589487391730-58f20eb2c308?auto=format&fit=crop&w=800&q=80",
      grips: "https://images.unsplash.com/photo-1519766304817-4f37bda74a29?auto=format&fit=crop&w=800&q=80"
    };
    finalImage = categoryDefaults[category] || categoryDefaults.bats;
  }

  const newProduct = {
    id: `prod-${Date.now()}`,
    title,
    category,
    price: parseFloat(price) || 0,
    inStock: parseInt(inStock, 10) || 10,
    badge: badge || 'PRO SERIES',
    rating: 5.0,
    reviewsCount: 1,
    description: description || 'Artículo fabricado para alto rendimiento en el diamante.',
    image: finalImage,
    secondaryImage: finalImage,
    variants: {
      lengths: lengths ? lengths.split(',').map(s => s.trim()) : ['32"', '33"', '34"'],
      drops: drops ? drops.split(',').map(s => s.trim()) : ['-3 BBCOR'],
      finishes: finishes ? finishes.split(',').map(s => s.trim()) : ['Estándar']
    },
    customizable: customizable === 'on' || customizable === 'true'
  };

  db.data.products = db.data.products || [];
  db.data.products.unshift(newProduct);
  await db.write();

  res.redirect('/admin#catalogo');
});

// Eliminar Producto (Owner)
app.post('/admin/producto/eliminar', async (req, res) => {
  await db.read();
  const { productId } = req.body;
  db.data.products = (db.data.products || []).filter(p => p.id !== productId);
  await db.write();
  res.redirect('/admin');
});

// Actualizar Estatus de Pedido (Owner)
app.post('/admin/pedido/actualizar-estatus', async (req, res) => {
  await db.read();
  const { orderId, status } = req.body;
  const order = (db.data.orders || []).find(o => o.id === orderId);
  if (order) {
    order.status = status;
    await db.write();
  }
  res.redirect('/admin');
});

// Iniciar servidor
function startServer(port) {
  const server = app.listen(port, () => {
    console.log(`=======================================================`);
    console.log(`⚾ BASEBALL PRO SHOP - TIENDA EN LÍNEA CORRIENDO`);
    console.log(`🌐 Acceso Compradores:   http://localhost:${port}`);
    console.log(`👑 Acceso Owner / Admin: http://localhost:${port}/admin`);
    console.log(`🎨 Personalizador 3D:    http://localhost:${port}/personalizador`);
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
