<div align="center">

# Rikka Takarada MD

### Bot modular de WhatsApp con Node.js y Baileys

<img src="./src/rikka-support/assets/menu.png" alt="Menú de Rikka Takarada MD" width="680">

[![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Licencia: MIT](https://img.shields.io/badge/Licencia-MIT-blue.svg)](./LICENSE)
[![WhatsApp](https://img.shields.io/badge/WhatsApp-Baileys-25D366?logo=whatsapp&logoColor=white)](https://www.whatsapp.com/)

</div>

---

## Acerca del proyecto

**Rikka Takarada MD** es un bot de WhatsApp escrito en JavaScript (ES modules) que usa un fork de [Baileys](https://github.com/this-xys/bails) para conectarse. Sus comandos se organizan en módulos dentro de `cmds/`; el cargador los descubre de forma recursiva y puede recargarlos cuando se editan mientras el proceso está activo.

El proyecto incluye, entre otras categorías, herramientas de grupo y administración, búsquedas, multimedia, descargas, anime y notificaciones. Para ver la lista de comandos disponible en tu versión, usa `menu` o `help` desde WhatsApp con el prefijo configurado.

## Requisitos

- Node.js **20 o superior**.
- npm **10.9.4 o superior**.
- Conexión a Internet y una cuenta de WhatsApp que puedas vincular.

Algunos comandos dependen de servicios externos, APIs o herramientas del sistema; su disponibilidad puede variar independientemente del bot.

## Instalación

```bash
git clone https://github.com/JhonClD/Rikka-TakaradaMD.git
cd Rikka-TakaradaMD
npm ci
```

### Protege los datos locales

El bot guarda la sesión de WhatsApp en `Sessions/` y su base de datos en `database.json`. **No publiques ni compartas esos datos.** Antes de ejecutar `git add`, crea un `.gitignore` local que los excluya, junto con las dependencias, las variables privadas y los archivos temporales:

```gitignore
node_modules/
.env
Sessions/
database.json
lib/system/tmp/
```

Comprueba siempre `git status` antes de hacer commit. La sesión contiene credenciales que permiten acceder a la cuenta vinculada.

## Primer inicio y vinculación

Inicia el bot desde la carpeta del proyecto:

```bash
npm start
```

Si todavía no existe una sesión, el programa ofrece dos métodos: escanear un código QR o vincular con un código de ocho dígitos. También puedes seleccionar el método directamente:

```bash
npm start -- --qr   # mostrar QR
npm start -- code    # solicitar número y generar código de vinculación
```

Para el código de vinculación, introduce el número en formato internacional, con el código de país. Completa el proceso desde **WhatsApp → Dispositivos vinculados**. Una vez guardada la sesión, los siguientes inicios la reutilizan.

## Configuración

- **`settings.js`** contiene la configuración global inicial, incluido el propietario y datos de integración. Revísalo antes de poner en marcha tu propia instancia y reemplaza los valores que no te pertenezcan.
- Los ajustes del bot y de los chats se guardan en **`database.json`**. El prefijo inicial definido por el proyecto es `/`; consulta el menú y los ajustes actuales si ya ejecutaste el bot.
- Algunas integraciones admiten variables de entorno. El proyecto incluye un cargador mínimo de `.env` para ciertos módulos; revisa las variables que lee cada comando antes de configurarlas. Nunca subas `.env` al repositorio.

> **Aviso de seguridad:** el código actual incluye valores de acceso configurados directamente en archivos fuente. Si mantienes o despliegas este proyecto, considera esos valores expuestos: rótalos o revócalos con sus proveedores y usa un mecanismo de secretos adecuado. No los copies a documentación, issues ni commits.

## Comandos y módulos

Los comandos se encuentran en `cmds/imported-rikka/`, agrupados por función:

| Carpeta | Ejemplos de funciones |
|---|---|
| `ai/` | Funciones de IA |
| `anime/` | Búsqueda, descargas y avisos de anime |
| `downloads/` | Descargadores y reproducción multimedia |
| `general/`, `search/` | Búsquedas y utilidades generales |
| `group/`, `admin/` | Bienvenida y administración de grupos |
| `media/` | Stickers, conversiones y multimedia |
| `owner/` | Ajustes y herramientas del propietario |
| `info/`, `tools/` | Menú, estado, notificaciones y utilidades |

El menú del bot es la referencia más actual para los nombres y alias de comandos habilitados. Algunos comandos requieren permisos de administrador del grupo o del propietario.

## Desarrollo

El cargador de comandos está en [`lib/system/cmdsloader.js`](./lib/system/cmdsloader.js), y la lógica principal se reparte entre `index.js`, `handler.js` y `lib/system/`. Para añadir o modificar una función, revisa primero la estructura de los comandos existentes y sus permisos.

El script de npm disponible es `start` (`npm start`). No hay scripts de test o lint declarados en `package.json` en esta versión.

## Seguridad y uso responsable

- Protege `Sessions/`, `database.json` y cualquier archivo `.env`; no los compartas ni los incluyas en commits.
- Revisa `settings.js` y sustituye las credenciales y el identificador del propietario antes de desplegar tu propia instancia.
- Los comandos de propietario pueden ejecutar código o acciones administrativas. Limita el acceso al propietario de confianza y no expongas el bot a usuarios desconocidos.
- Respeta los términos de WhatsApp y de los servicios externos que utilices. La disponibilidad de descargadores y APIs de terceros no está garantizada.

## Licencia

Este repositorio declara la licencia [MIT](./LICENSE). Revisa también las licencias y condiciones de las dependencias y servicios de terceros.
