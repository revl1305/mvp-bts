# Baseball Shop Web

Este es un proyecto **Node.js + Express** que implementa una tienda en línea para artículos de béisbol.

## Requisitos
- **Node.js** (v18 o superior)
- **npm**

## Instalación
```bash
# Ir al directorio del proyecto
cd C:\Users\rdrva\.gemini\scratch\baseball-shop-web

# Instalar dependencias
npm install
```

## Ejecutar
```bash
npm start   # o npm run dev para recargar con nodemon
```
El servidor quedará escuchando en **http://localhost:3000**. Abra esa URL en su navegador para ver la página principal.

## Estructura del proyecto
- `server.js` – servidor Express, rutas públicas y de vendedores, gestión de productos y pedidos usando **lowdb** (JSON).
- `views/` – plantillas **EJS** (`index.ejs`, `product.ejs`, `cart.ejs`, `checkout.ejs`, `vendor/*`).
- `public/` – assets estáticos (CSS, imágenes subidas).
- `db.json` – base de datos simple (productos, órdenes, vendedores).
- `package.json` – dependencias: `express`, `ejs`, `body-parser`, `cors`, `multer`, `lowdb`, `nodemon`.

## Flujo básico
1. **Inicio** (`/`) – muestra los productos disponibles.
2. **Detalle** (`/product/:id`) – información del producto y botón “Agregar al carrito”.
3. **Carrito** (`/cart`) – lista de productos añadidos.
4. **Checkout** (`/checkout`) – formulario de datos de compra y simulación de pago.
5. **Vendedores** (`/vendor/login`) – crear/entrar como vendedor, subir productos con imágenes y datos personalizados (longitud, peso, etc.).

## Próximos pasos (opcional)
- Implementar autenticación real (sessions / JWT).
- Integrar pasarelas de pago reales (Stripe, PayPal).
- Añadir estimación de entrega, opciones de pickup, integración con TikTok Shop, etc.
- Mejorar UI con un framework CSS (Tailwind, Bootstrap) y añadir el hero video/slideshow.

---
Una vez que haya ejecutado `npm start`, abra **http://localhost:3000** en su navegador para ver la tienda en funcionamiento.
