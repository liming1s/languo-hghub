// 反向隧道：把服务器 127.0.0.1:1080 转发到本机的代理 127.0.0.1:7890
// 这样服务器就能借本机的海外出口访问黄果
import { Client } from 'ssh2'
import net from 'node:net'

const SERVER = { host: '103.236.97.121', port: 27386, username: 'root', password: 'CzApTvWm3Sf9' }
const LOCAL_PROXY_PORT = 7890
const REMOTE_PORT = 1080

let attempt = 0

function connect() {
  attempt++
  const conn = new Client()
  let opened = false

  conn
    .on('ready', () => {
      opened = true
      attempt = 0
      conn.forwardIn('127.0.0.1', REMOTE_PORT, (err) => {
        if (err) {
          console.log('[tunnel] 端口转发失败: ' + err.message)
          return
        }
        console.log('[tunnel] 已建立：服务器 127.0.0.1:' + REMOTE_PORT + ' ← 本机 ' + LOCAL_PROXY_PORT)
      })
    })
    .on('tcp connection', (info, accept, reject) => {
      const channel = accept()
      const socket = net.connect(LOCAL_PROXY_PORT, '127.0.0.1')
      socket.on('connect', () => {
        channel.pipe(socket)
        socket.pipe(channel)
      })
      socket.on('error', () => {
        try {
          channel.close()
        } catch {}
      })
      channel.on('error', () => {
        try {
          socket.destroy()
        } catch {}
      })
      channel.on('close', () => socket.destroy())
      socket.on('close', () => {
        try {
          channel.close()
        } catch {}
      })
    })
    .on('close', () => {
      console.log('[tunnel] 连接关闭，3 秒后重连（第 ' + attempt + ' 次）')
      setTimeout(connect, 3000)
    })
    .on('error', (err) => {
      console.log('[tunnel] 错误: ' + err.message)
    })

  conn.connect({ ...SERVER, keepaliveInterval: 20000, keepaliveCountMax: 3, readyTimeout: 25000 })
}

connect()
setInterval(() => {
  const mem = Math.round(process.memoryUsage().rss / 1024 / 1024)
  console.log('[tunnel] 心跳 ' + new Date().toISOString().slice(11, 19) + ' 内存 ' + mem + 'MB')
}, 300000)
