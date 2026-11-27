const express = require('express');
const http = require('http');
const socketIO = require('socket.io');
const fs = require('fs');
const path = require('path');

// 🕒 LOKALE ZEIT (CET) - KORREKT
const originalConsoleLog = console.log.bind(console);
const logWithTime = (...args) => {
    const now = new Date();
    const time = `[${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}:${now.getSeconds().toString().padStart(2, '0')}.${now.getMilliseconds().toString().padStart(3, '0')}]`;
    originalConsoleLog(time, ...args);
};
console.log = logWithTime;

const ARCHIVEDIR = path.join(__dirname, 'archive');

if (!fs.existsSync(ARCHIVEDIR)) fs.mkdirSync(ARCHIVEDIR);

const app = express();
const server = http.createServer(app);
const io = socketIO(server);
const PORT = 80;
const HOST = '0.0.0.0';
const ADMIN_PIN = "1111";  // PIN für Admin-Löschaktion

const STATEFILE = path.join(__dirname, 'state.json');

let state = {
    tables: {},
    orderLog: []
};

function loadState() {
    if (fs.existsSync(STATEFILE)) {
        try {
            const data = fs.readFileSync(STATEFILE, 'utf-8');
            state = JSON.parse(data);
            console.log('State erfolgreich geladen.');
        } catch (err) {
            console.error('Fehler beim Laden des States:', err);
        }
    } else {
        console.log('Keine gespeicherten Daten gefunden. Neuer State erstellt.');
    }
}

function persist() {
    try {
        fs.writeFileSync(STATEFILE, JSON.stringify(state, null, 2));
    } catch (err) {
        console.error('Fehler beim Speichern:', err);
    }
}

loadState();

const thekeSockets = new Set();
const bedienungSockets = new Map();

function sendBestellungToTheke(orderEntry) {
    console.log(`Sende Bestellung ${orderEntry.id} an ${thekeSockets.size} Theken`);
    thekeSockets.forEach(socketId => {
        io.to(socketId).emit('newOrderToTheke', orderEntry);
    });
}

function isDuplicateOrder(newOrder) {
    return state.orderLog.some(o =>
        o.person === newOrder.person &&
        o.table === newOrder.table &&
        o.timestamp === newOrder.timestamp &&
        o.bedienung !== newOrder.bedienung
    );
}

io.on('connection', (socket) => {
    console.log('Client verbunden:', socket.id);

    socket.on('registerBedienung', (bedienungName) => {
        if (!bedienungName) return;
        bedienungSockets.set(String(bedienungName), socket.id);
        console.log(`Bedienung registriert: ${bedienungName} mit Socket ${socket.id}`);
    });

    socket.on('registerTheke', () => {
        thekeSockets.add(socket.id);
        console.log(`Theke verbunden mit Socket ${socket.id}`);
    });

    socket.on('sendOrder', (data) => {
        if (!data || !data.id) {
            console.error('Fehler: Bestellung ohne ID empfangen.');
            socket.emit('orderRejected', { reason: 'Keine ID übermittelt' });
            return;
        }

        const orderEntry = {
            id: data.id,
            bedienung: data.bedienung,
            row: data.row,
            table: data.table,
            person: data.person,
            order: data.order,
            status: 'offen',
            timestamp: data.timestamp || Date.now()
        };

        if (isDuplicateOrder(orderEntry)) {
            console.log(`Dublette erkannt, Bestellung von Bedienung ${orderEntry.bedienung} wird nicht gespeichert.`);
            socket.emit('orderRejectedDuplicate', orderEntry);
            return;
        }

        state.orderLog.push(orderEntry);
        persist();

        bedienungSockets.forEach((socketId, bedienung) => {
            console.log(`Sende neue Bestellung ${orderEntry.id} an Bedienung ${bedienung} mit SocketId ${socketId}`);
            io.to(socketId).emit('newOrder', orderEntry);
        });

        const senderSocketId = bedienungSockets.get(orderEntry.bedienung);
        if (senderSocketId) {
            io.to(senderSocketId).emit('updateOrderStatus', { id: orderEntry.id, status: 'offen' });
        }

        sendBestellungToTheke(orderEntry);

        socket.emit('orderConfirmed', orderEntry);
        console.log('Neue Bestellung eingegangen:', orderEntry.id);
        console.log('Aktuelle Bedienungssockets:', Array.from(bedienungSockets.entries()));
    });

    socket.on('orderPaid', (data) => {
        if (!data || !data.id) return;

        const entry = state.orderLog.find(o => String(o.id) === String(data.id));
        if (entry) {
            entry.status = 'bezahlt';
            persist();
            io.emit('orderPaid', entry);
            io.emit('bestellungStatusUpdate', { ...entry, status: 'bezahlt' });
            console.log('Order marked as paid:', entry.id);
        }
    });

    socket.on('orderServed', (data) => {
        if (!data || !data.id) return;

        const entry = state.orderLog.find(o => String(o.id) === String(data.id));
        if (entry) {
            entry.status = 'ausgegeben';
            persist();
            io.emit('bestellungStatusUpdate', entry);
            console.log('Order marked as served:', entry.id);
        }
    });

    socket.on('clearCustomerOrders', (data) => {
        if (!data) return;

        let { row, table, persons } = data;
        row = String(row);
        table = Number(table);
        if (!Array.isArray(persons)) persons = [persons];

        console.log(`Bestellungen löschen für Reihe ${row}, Tisch ${table}, Personen ${persons}`);

        const affectedOrders = state.orderLog.filter(entry =>
            String(entry.row) === row &&
            Number(entry.table) === table &&
            persons.includes(Number(entry.person))
        );

        affectedOrders.forEach(order => {
            order.status = 'bezahlt'; // Oder löschen, je nach Logik
        });

    state.orderLog.forEach(entry => {
  if (
    String(entry.row) === String(row) &&
    Number(entry.table) === Number(table) &&
    persons.includes(Number(entry.person))
  ) {
    entry.status = "bezahlt";
  }
});

persist();
io.emit("bestellungStatusUpdate", { row, table, persons, status: "bezahlt" });


        affectedOrders.forEach(order => {
            io.emit('bestellungStatusUpdate', { ...order, status: 'bezahlt' });
            thekeSockets.forEach(socketId => {
                io.to(socketId).emit('bestellungStatusUpdate', { ...order, status: 'bezahlt' });
            });
        });

        console.log('Event customerOrdersCleared und rote Markierungen an Theke gesendet.');
    });

    socket.on('resetAllOrders', () => {
        state.orderLog = [];
        persist();
        io.emit('initialOrderLog', state.orderLog);
        io.emit('resetAllOrders');
        console.log('Alle Bestellungen RAM gelöscht und Clients informiert.');
    });

    socket.on('wipeStateFile', () => {
        try {
            if (fs.existsSync(STATEFILE)) fs.unlinkSync(STATEFILE);
            state.orderLog = [];
            state.tables = {};
            persist();
            io.emit('initialOrderLog', state.orderLog);
            io.emit('resetAllOrders');
            console.log('State file gelöscht und Clients informiert.');
        } catch (err) {
            console.error('Fehler beim Löschen der state.json:', err);
        }
    });

    socket.on('adminResetRam', (data, callback) => {
        state.orderLog = [];
        persist();
        io.emit('initialOrderLog', state.orderLog);
        io.emit('resetAllOrders');
        console.log('Admin Arbeitsspeicher geleert.');
        if (typeof callback === 'function') callback({ ok: true });
    });

    socket.on('adminWipe', (data, callback) => {
        try {
            if (data.pin !== ADMIN_PIN) {
                if (typeof callback === 'function') callback({ ok: false, error: 'Falscher PIN' });
                return;
            }
            
// LOKALE CET-ZEIT (statt UTC)
const now = new Date();
const timestamp = now.getFullYear() + '-' +
    String(now.getMonth() + 1).padStart(2, '0') + '-' +
    String(now.getDate()).padStart(2, '0') + 'T' +
    String(now.getHours()).padStart(2, '0') + '-' +
    String(now.getMinutes()).padStart(2, '0') + '-' +
    String(now.getSeconds()).padStart(2, '0') + '-' +
    String(now.getMilliseconds()).padStart(3, '0') + 'Z';

const archiveFile = path.join(ARCHIVEDIR, `orderlog-timestamp_${timestamp}.json`);
fs.writeFileSync(archiveFile, JSON.stringify(state.orderLog, null, 2));
console.log(`Archiv erstellt: ${archiveFile}`);


            // RAM leeren
            state.orderLog = [];
            state.tables = {};

            persist();

            io.emit('initialOrderLog', state.orderLog);
            io.emit('resetAllOrders');

            console.log('Admin Festplatte gelöscht und Archiv erstellt.');
            if (typeof callback === 'function') callback({ ok: true, archive: archiveFile });
        } catch (err) {
            console.error('Fehler beim Admin-Wipe:', err);
            if (typeof callback === 'function') callback({ ok: false, error: err.message });
        }
    });

    socket.on('deleteAllOrdersByBedienung', (data) => {
        const bedienung = data.bedienung ? String(data.bedienung) : null;
        if (!bedienung) return;
        console.log(`Lösche alle Bestellungen der Bedienung ${bedienung}`);
        state.orderLog = state.orderLog.filter(o => String(o.bedienung) !== bedienung);
        persist();
        io.emit('initialOrderLog', state.orderLog);
        console.log(`Alle Bestellungen von ${bedienung} entfernt.`);
    });

    socket.on('logout', (bedienungName, callback) => {
        try {
            if (bedienungSockets.has(bedienungName)) {
                bedienungSockets.delete(bedienungName);
                console.log(`Bedienung ${bedienungName} ausgeloggt auf Anfrage.`);
            }
            if (typeof callback === 'function') callback({ ok: true });
        } catch (err) {
            console.error(`Fehler beim Logout von ${bedienungName}:`, err);
            if (typeof callback === 'function') callback({ ok: false, error: err.message });
        }
    });

    socket.on('requestInitialData', () => {
        socket.emit('initialData', state.tables);
        socket.emit('initialOrderLog', state.orderLog);
    });

    socket.on('disconnect', () => {
        if (thekeSockets.has(socket.id)) {
            thekeSockets.delete(socket.id);
            console.log(`Theke getrennt: ${socket.id}`);
        }
        for (const [name, id] of bedienungSockets.entries()) {
            if (id === socket.id) {
                bedienungSockets.delete(name);
                console.log(`Bedienung getrennt: ${name}`);
                break;
            }
        }
         
    });
});

// ← HIER DEN CLEANUP CODE HINZUFÜGEN (AUßERHALB von io.on!)
setInterval(() => {
    for (const [name, socketId] of bedienungSockets.entries()) {
        if (!io.sockets.sockets.get(socketId)) {
            console.log('Alte Bedienung bereinigt:', name);
            bedienungSockets.delete(name);
        }
    }
}, 30000);

// HTTP Routen
app.get('/Bedienung.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'Bedienung.html'));
});

app.use(express.static(__dirname)); 

// Bestehende Route
app.get('/Theke.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'Theke.html'));
});

// ✅ NEUE Routen für spezialisierte Theken
app.get('/Theke_essen.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'Theke_essen.html'));
});

app.get('/Theke_getraenke.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'Theke_getraenke.html'));
});



app.get('/socket.io.js', (req, res) => {
    res.sendFile(path.join(__dirname, 'node_modules', 'socket.io', 'dist', 'socket.io.js'));
});
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'Bedienung.html'));
});

server.listen(PORT, HOST, () => {
    console.log(`Server läuft auf http://${HOST}:${PORT}`);
});
