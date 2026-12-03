'use strict';

function isValidTime(value) {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(value || '');
}

function nextDate(time, now = new Date()) {
  const [hour, minute] = time.split(':').map(Number);
  const target = new Date(now);
  target.setHours(hour, minute, 0, 0);
  if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1);
  return target;
}

class Scheduler {
  constructor(onFire, log = () => {}) {
    this.onFire = onFire;
    this.log = log;
    this.timer = null;
    this.time = null;
  }

  start(time) {
    this.stop();
    if (!isValidTime(time)) {
      this.log('时间格式无效，定时任务未启动:', time);
      return false;
    }
    this.time = time;
    const target = nextDate(time);
    const delay = target.getTime() - Date.now();
    this.log(`下次发送时间: ${target.toLocaleString('zh-CN', { hour12: false })}`);
    this.timer = setTimeout(() => {
      this.timer = null;
      Promise.resolve(this.onFire()).finally(() => this.start(this.time));
    }, delay);
    return true;
  }

  stop() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  reschedule(time) {
    this.start(time);
  }
}

module.exports = { Scheduler, isValidTime, nextDate };
