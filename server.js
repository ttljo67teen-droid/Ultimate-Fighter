const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const crypto = require("crypto");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*" },
  pingInterval: 25000,
  pingTimeout: 20000
});

app.use(express.static("public"));

const PORT = process.env.PORT || 3000;
const rooms = new Map();
const waitingQueue = [];

const FIGHTERS = {
  ninja:   { name: "Shadow Ninja", color: "#7c5cff" },
  warrior: { name: "Fire Warrior", color: "#f05b45" },
  cyber:   { name: "Cyber Fighter", color: "#21c7c9" },
  monk:    { name: "Martial Monk", color: "#e0a33b" }
};
const MAPS = ["dojo", "night", "desert", "ice"];
const LEVELS = ["easy", "medium", "hard"];

function roomCode() {
  return crypto.randomBytes(3).toString("hex").slice(0, 4).toUpperCase();
}
function safeChoice(value, choices, fallback) {
  return choices.includes(value) ? value : fallback;
}
function makePlayer(id, slot, fighterKey, isBot = false) {
  const fighter = FIGHTERS[fighterKey] || FIGHTERS.ninja;
  return {
    id, slot, isBot,
    fighter: fighterKey,
    name: isBot ? "COMPUTER" : fighter.name.toUpperCase(),
    color: isBot ? "#f05b45" : fighter.color,
    x: slot === 0 ? 205 : 695,
    y: 0, vy: 0, hp: 100,
    facing: slot === 0 ? 1 : -1,
    blocking: false,
    attack: "",
    attackTimer: 0,
    cooldown: 0,
    hitDone: false,
    prevPunch: false,
    prevKick: false,
    input: {}
  };
}
function createRoom(hostSocket, options, mode) {
  let code = roomCode();
  while (rooms.has(code)) code = roomCode();

  const room = {
    code,
    mode,
    map: safeChoice(options.map, MAPS, "dojo"),
    difficulty: safeChoice(options.difficulty, LEVELS, "medium"),
    players: [
      makePlayer(hostSocket.id, 0,
        safeChoice(options.fighter, Object.keys(FIGHTERS), "ninja"))
    ],
    started: false,
    timer: null,
    createdAt: Date.now()
  };
  rooms.set(code, room);
  hostSocket.join(code);
  hostSocket.data.roomCode = code;
  hostSocket.data.slot = 0;
  return room;
}
function publicState(room) {
  return {
    roomCode: room.code,
    mode: room.mode,
    map: room.map,
    players: room.players.map(p => ({
      slot: p.slot, name: p.name, fighter: p.fighter,
      color: p.color, x: p.x, y: p.y, hp: p.hp,
      facing: p.facing, blocking: p.blocking, attack: p.attack
    }))
  };
}
function removeFromQueue(socketId) {
  for (let i = waitingQueue.length - 1; i >= 0; i--) {
    if (waitingQueue[i].socketId === socketId) waitingQueue.splice(i, 1);
  }
}
function finishRoom(room, message) {
  if (!rooms.has(room.code)) return;
  room.started = false;
  if (room.timer) clearTimeout(room.timer);
  io.to(room.code).emit("gameOver", message);
}
function addBot(room) {
  if (!room || room.started || room.players.length !== 1) return;
  room.players.push(makePlayer("BOT_" + room.code, 1, "warrior", true));
  room.started = true;
  io.to(room.code).emit("gameStarted", publicState(room));
  io.to(room.code).emit("notice", "No online player found. Computer opponent joined!");
}
function joinAsSecond(room, socket, fighterKey) {
  room.players.push(makePlayer(socket.id, 1,
    safeChoice(fighterKey, Object.keys(FIGHTERS), "ninja")));
  room.started = true;
  if (room.timer) clearTimeout(room.timer);
  socket.join(room.code);
  socket.data.roomCode = room.code;
  socket.data.slot = 1;
  io.to(room.code).emit("gameStarted", publicState(room));
}
function getPlayer(socket) {
  const room = rooms.get(socket.data.roomCode);
  if (!room || !room.started) return null;
  const player = room.players.find(p => p.id === socket.id);
  return player ? { room, player } : null;
}

io.on("connection", socket => {
  socket.on("quickMatch", options => {
    removeFromQueue(socket.id);
    const room = createRoom(socket, options || {}, "quick");
    socket.emit("roomCreated", { code: room.code, mode: "quick" });
    socket.emit("notice", "Searching for another online player for 10 seconds...");

    let match = null;
    while (waitingQueue.length && !match) {
      const entry = waitingQueue.shift();
      const candidate = rooms.get(entry.code);
      const candidateSocket = io.sockets.sockets.get(entry.socketId);
      if (candidate && !candidate.started && candidate.players.length === 1 &&
          candidateSocket && candidateSocket.connected) {
        match = candidate;
      }
    }

    if (match) {
      rooms.delete(room.code);
      socket.leave(room.code);
      joinAsSecond(match, socket, options && options.fighter);
      io.to(match.code).emit("notice", "Online opponent found!");
      return;
    }

    waitingQueue.push({ socketId: socket.id, code: room.code });
    room.timer = setTimeout(() => {
      removeFromQueue(socket.id);
      if (rooms.has(room.code) && !room.started) addBot(room);
    }, 10000);
  });

  socket.on("playBot", options => {
    removeFromQueue(socket.id);
    const room = createRoom(socket, options || {}, "bot");
    socket.emit("roomCreated", { code: room.code, mode: "bot" });
    addBot(room);
  });

  socket.on("createFriendRoom", options => {
    removeFromQueue(socket.id);
    const room = createRoom(socket, options || {}, "friend");
    socket.emit("roomCreated", { code: room.code, mode: "friend" });
    socket.emit("notice", "Room created. Share the code with your friend.");
  });

  socket.on("joinFriendRoom", data => {
    const code = String(data && data.code || "").trim().toUpperCase();
    const room = rooms.get(code);
    if (!room || room.mode !== "friend") {
      socket.emit("errorMessage", "Room not found. Check the code.");
      return;
    }
    if (room.started || room.players.length !== 1) {
      socket.emit("errorMessage", "This room is already full.");
      return;
    }
    joinAsSecond(room, socket, data && data.fighter);
    io.to(code).emit("notice", "Friend connected. Fight!");
  });

  socket.on("controls", controls => {
    const result = getPlayer(socket);
    if (!result) return;
    const c = controls || {};
    result.player.input = {
      left: !!c.left, right: !!c.right, jump: !!c.jump,
      punch: !!c.punch, kick: !!c.kick, block: !!c.block
    };
  });

  socket.on("disconnect", () => {
    removeFromQueue(socket.id);
    const code = socket.data.roomCode;
    const room = rooms.get(code);
    if (!room) return;
    if (room.timer) clearTimeout(room.timer);
    io.to(code).emit("opponentLeft");
    rooms.delete(code);
  });
});

function updatePlayer(p) {
  const c = p.input || {};
  const speed = p.isBot ? 3.5 : 4.4;

  if (c.left) p.x -= speed;
  if (c.right) p.x += speed;
  p.x = Math.max(45, Math.min(855, p.x));

  if (c.jump && p.y === 0) p.vy = 13;
  p.vy -= 0.72;
  p.y += p.vy;
  if (p.y < 0) { p.y = 0; p.vy = 0; }

  p.blocking = !!c.block;
  if (p.cooldown > 0) p.cooldown--;
  if (p.attackTimer > 0) p.attackTimer--;
  if (p.attackTimer === 0) {
    p.attack = "";
    p.hitDone = false;
  }

  if (p.cooldown === 0 && !p.attack) {
    if (c.punch && !p.prevPunch) {
      p.attack = "punch"; p.attackTimer = 12; p.cooldown = 23;
    } else if (c.kick && !p.prevKick) {
      p.attack = "kick"; p.attackTimer = 16; p.cooldown = 30;
    }
  }
  p.prevPunch = !!c.punch;
  p.prevKick = !!c.kick;
}
function updateBot(room, bot, enemy) {
  const settings = {
    easy:   {range: 105, move: 2.1, attack: 0.045, block: 0.04},
    medium: {range: 112, move: 3.0, attack: 0.12, block: 0.10},
    hard:   {range: 125, move: 3.8, attack: 0.23, block: 0.20}
  }[room.difficulty];

  const dx = enemy.x - bot.x;
  const d = Math.abs(dx);
  bot.input = {
    left: dx < -settings.range,
    right: dx > settings.range,
    jump: false,
    punch: d < settings.range && Math.random() < settings.attack,
    kick: d < settings.range && Math.random() < settings.attack * 0.65,
    block: d < 105 && Math.random() < settings.block
  };
  // Bot movement is slower/faster by difficulty.
  const before = bot.x;
  updatePlayer(bot);
  if (bot.input.left) bot.x = before - settings.move;
  if (bot.input.right) bot.x = before + settings.move;
  bot.x = Math.max(45, Math.min(855, bot.x));
}
function updateRoom(room) {
  if (!room.started || room.players.length !== 2) return;
  const [p1, p2] = room.players;

  for (const p of room.players) {
    if (p.isBot) updateBot(room, p, p1);
    else updatePlayer(p);
  }

  p1.facing = p1.x <= p2.x ? 1 : -1;
  p2.facing = p2.x <= p1.x ? 1 : -1;

  for (const p of room.players) {
    const enemy = p === p1 ? p2 : p1;
    const hitFrame = p.attack === "punch" ? 7 : 10;
    if (p.attack && p.attackTimer === hitFrame && !p.hitDone) {
      const distance = Math.abs(p.x - enemy.x);
      const range = p.attack === "punch" ? 92 : 115;
      if (distance < range && Math.abs(p.y - enemy.y) < 75) {
        let damage = p.attack === "punch" ? 8 : 12;
        if (enemy.blocking) damage = Math.max(1, Math.ceil(damage * 0.25));
        enemy.hp = Math.max(0, enemy.hp - damage);
      }
      p.hitDone = true;
    }
  }

  io.to(room.code).emit("gameState", publicState(room));

  if (p1.hp <= 0 || p2.hp <= 0) {
    const winner = p1.hp <= 0 ? p2.name : p1.name;
    finishRoom(room, winner + " WINS!");
    setTimeout(() => {
      rooms.delete(room.code);
    }, 15000);
  }
}

setInterval(() => {
  for (const room of rooms.values()) updateRoom(room);
}, 1000 / 30);

app.get("/health", (_req, res) => res.json({ ok: true }));

server.listen(PORT, "0.0.0.0", () => {
  console.log("Ultimate Fighter Arena listening on port " + PORT);
});
