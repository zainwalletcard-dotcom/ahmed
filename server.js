const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const cors = require('cors');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  }
});

const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'data.json');
const UPLOADS_DIR = path.join(__dirname, 'uploads');

// Ensure database and uploads directory exist
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR);
}

if (!fs.existsSync(DATA_FILE)) {
  fs.writeFileSync(DATA_FILE, JSON.stringify({ users: [], messages: [] }, null, 2));
}

// Database Helpers
function readDb() {
  try {
    const data = fs.readFileSync(DATA_FILE, 'utf8');
    return JSON.parse(data);
  } catch (err) {
    return { users: [], messages: [] };
  }
}

function writeDb(data) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
}

// Password hashing utility
function hashPassword(password) {
  return crypto.createHash('sha256').update(password).digest('hex');
}

// Middleware
app.use(cors());
app.use(express.json());
app.use('/uploads', express.static(UPLOADS_DIR));
// Serve static built frontend files if they exist
app.use(express.static(path.join(__dirname, 'frontend/dist')));

// Configure Multer for File Uploads
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, UPLOADS_DIR);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    cb(null, uniqueSuffix + path.extname(file.originalname));
  }
});

const upload = multer({
  storage: storage,
  limits: { fileSize: 50 * 1024 * 1024 } // 50MB limit
});

// Authentication API
app.post('/api/register', (req, res) => {
  const { username, password, displayName } = req.body;
  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password are required' });
  }

  const db = readDb();
  const existingUser = db.users.find(u => u.username.toLowerCase() === username.toLowerCase());
  
  if (existingUser) {
    return res.status(400).json({ error: 'Username already exists' });
  }

  const newUser = {
    username: username.trim(),
    passwordHash: hashPassword(password),
    displayName: (displayName || username).trim(),
    profilePic: '',
    status: 'Hey there! I am using WhatsApp Clone.',
    createdAt: new Date().toISOString()
  };

  db.users.push(newUser);
  writeDb(db);

  // Return user info excluding passwordHash
  const { passwordHash, ...userResponse } = newUser;
  res.status(201).json(userResponse);
});

app.post('/api/login', (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password are required' });
  }

  const db = readDb();
  const user = db.users.find(u => u.username.toLowerCase() === username.toLowerCase());

  if (!user || user.passwordHash !== hashPassword(password)) {
    return res.status(401).json({ error: 'Invalid username or password' });
  }

  const { passwordHash, ...userResponse } = user;
  res.json(userResponse);
});

// Get User Profile
app.get('/api/users/:username', (req, res) => {
  const db = readDb();
  const user = db.users.find(u => u.username.toLowerCase() === req.params.username.toLowerCase());
  if (!user) {
    return res.status(404).json({ error: 'User not found' });
  }
  const { passwordHash, ...userResponse } = user;
  res.json(userResponse);
});

// Update Profile
app.post('/api/profile/update', (req, res) => {
  const { username, displayName, status, profilePic } = req.body;
  const db = readDb();
  const userIndex = db.users.findIndex(u => u.username.toLowerCase() === username.toLowerCase());

  if (userIndex === -1) {
    return res.status(404).json({ error: 'User not found' });
  }

  if (displayName) db.users[userIndex].displayName = displayName.trim();
  if (status !== undefined) db.users[userIndex].status = status.trim();
  if (profilePic !== undefined) db.users[userIndex].profilePic = profilePic;

  writeDb(db);
  const { passwordHash, ...userResponse } = db.users[userIndex];
  
  // Notify other clients about the user profile change
  io.emit('user-updated', userResponse);

  res.json(userResponse);
});

// File Upload Endpoint
app.post('/api/upload', upload.single('file'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No file uploaded' });
  }

  const fileUrl = `/uploads/${req.file.filename}`;
  let fileType = 'file';

  // Categorize file based on extension
  const ext = path.extname(req.file.originalname).toLowerCase();
  if (['.jpg', '.jpeg', '.png', '.gif', '.webp'].includes(ext)) {
    fileType = 'image';
  } else if (['.mp3', '.wav', '.ogg', '.m4a', '.webm'].includes(ext)) {
    fileType = 'audio';
  } else if (['.mp4', '.webm', '.ogg'].includes(ext)) {
    fileType = 'video';
  }

  res.json({
    url: fileUrl,
    type: fileType,
    filename: req.file.originalname
  });
});

// Get chat history between two users
app.get('/api/messages/:user1/:user2', (req, res) => {
  const { user1, user2 } = req.params;
  const db = readDb();
  const u1 = user1.toLowerCase();
  const u2 = user2.toLowerCase();

  const chatHistory = db.messages.filter(m => 
    (m.from.toLowerCase() === u1 && m.to.toLowerCase() === u2) ||
    (m.from.toLowerCase() === u2 && m.to.toLowerCase() === u1)
  );

  res.json(chatHistory);
});

// Get all users (except target user)
app.get('/api/users/all/:excludeUser', (req, res) => {
  const db = readDb();
  const exclude = req.params.excludeUser.toLowerCase();
  const usersList = db.users
    .filter(u => u.username.toLowerCase() !== exclude)
    .map(({ passwordHash, ...user }) => user);
  res.json(usersList);
});

// Socket.io Real-time Setup
const onlineUsers = new Map(); // username -> socket.id

io.on('connection', (socket) => {
  let loggedInUser = null;

  socket.on('register-user', (username) => {
    if (!username) return;
    loggedInUser = username.toLowerCase();
    onlineUsers.set(loggedInUser, socket.id);
    
    // Broadcast status online
    io.emit('user-status', { username: loggedInUser, online: true });

    // Mark messages sent to this user as 'delivered'
    const db = readDb();
    let updated = false;
    db.messages.forEach(m => {
      if (m.to.toLowerCase() === loggedInUser && m.status === 'sent') {
        m.status = 'delivered';
        updated = true;
        
        // Notify sender if online
        const senderSocket = onlineUsers.get(m.from.toLowerCase());
        if (senderSocket) {
          io.to(senderSocket).emit('message-status-updated', { msgId: m.id, status: 'delivered' });
        }
      }
    });

    if (updated) {
      writeDb(db);
    }
  });

  // Sending messages
  socket.on('send-message', (messageData) => {
    const { from, to, type, content, filename } = messageData;
    const db = readDb();
    
    const messageId = uuidv4();
    const timestamp = new Date().toISOString();
    const recipient = to.toLowerCase();
    const sender = from.toLowerCase();

    // Determine initial status: 'delivered' if recipient is online, else 'sent'
    const isRecipientOnline = onlineUsers.has(recipient);
    const initialStatus = isRecipientOnline ? 'delivered' : 'sent';

    const newMessage = {
      id: messageId,
      from: from,
      to: to,
      type: type || 'text',
      content: content,
      filename: filename || null,
      timestamp: timestamp,
      status: initialStatus
    };

    db.messages.push(newMessage);
    writeDb(db);

    // Send back to sender to confirm creation
    socket.emit('message-sent-confirmation', newMessage);

    // Send to recipient if online
    if (isRecipientOnline) {
      io.to(onlineUsers.get(recipient)).emit('receive-message', newMessage);
    }
  });

  // Message Seen / Read Receipt
  socket.on('message-seen', ({ msgId, from }) => {
    const db = readDb();
    const msg = db.messages.find(m => m.id === msgId);
    if (msg && msg.status !== 'read') {
      msg.status = 'read';
      writeDb(db);

      // Notify sender if online
      const senderSocket = onlineUsers.get(from.toLowerCase());
      if (senderSocket) {
        io.to(senderSocket).emit('message-status-updated', { msgId, status: 'read' });
      }
    }
  });

  // Seen all messages from a specific user
  socket.on('seen-all-messages', ({ fromUser, toUser }) => {
    const db = readDb();
    let updated = false;
    const from = fromUser.toLowerCase();
    const to = toUser.toLowerCase();

    db.messages.forEach(m => {
      if (m.from.toLowerCase() === from && m.to.toLowerCase() === to && m.status !== 'read') {
        m.status = 'read';
        updated = true;

        const senderSocket = onlineUsers.get(from);
        if (senderSocket) {
          io.to(senderSocket).emit('message-status-updated', { msgId: m.id, status: 'read' });
        }
      }
    });

    if (updated) {
      writeDb(db);
    }
  });

  // Typing Indicator
  socket.on('typing', ({ from, to, isTyping }) => {
    const recipientSocket = onlineUsers.get(to.toLowerCase());
    if (recipientSocket) {
      io.to(recipientSocket).emit('user-typing', { from, isTyping });
    }
  });

  // --- WebRTC Audio/Video Call Signaling ---
  socket.on('call-user', ({ offer, to, from, type }) => {
    const recipientSocket = onlineUsers.get(to.toLowerCase());
    if (recipientSocket) {
      io.to(recipientSocket).emit('incoming-call', { offer, from, type });
    } else {
      socket.emit('call-failed', { reason: 'User is offline' });
    }
  });

  socket.on('make-answer', ({ answer, to }) => {
    const recipientSocket = onlineUsers.get(to.toLowerCase());
    if (recipientSocket) {
      io.to(recipientSocket).emit('call-answered', { answer });
    }
  });

  socket.on('ice-candidate', ({ candidate, to }) => {
    const recipientSocket = onlineUsers.get(to.toLowerCase());
    if (recipientSocket) {
      io.to(recipientSocket).emit('ice-candidate', { candidate });
    }
  });

  socket.on('reject-call', ({ to }) => {
    const recipientSocket = onlineUsers.get(to.toLowerCase());
    if (recipientSocket) {
      io.to(recipientSocket).emit('call-rejected');
    }
  });

  socket.on('end-call', ({ to }) => {
    const recipientSocket = onlineUsers.get(to.toLowerCase());
    if (recipientSocket) {
      io.to(recipientSocket).emit('call-ended');
    }
  });

  // Query online status of a list of users
  socket.on('get-users-status', (usernames, callback) => {
    if (!Array.isArray(usernames)) return callback({});
    const statuses = {};
    usernames.forEach(name => {
      statuses[name] = onlineUsers.has(name.toLowerCase());
    });
    callback(statuses);
  });

  // Disconnection
  socket.on('disconnect', () => {
    if (loggedInUser) {
      onlineUsers.delete(loggedInUser);
      io.emit('user-status', { username: loggedInUser, online: false });
    }
  });
});

// Fallback for SPA routing in production
app.use((req, res) => {
  res.sendFile(path.join(__dirname, 'frontend/dist', 'index.html'));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Server is running on http://localhost:${PORT}`);
});
