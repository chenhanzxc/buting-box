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
  // nextTarget 用于在触发后生成下一次的精确时间（可传 Date / 时间戳 / HH:mm）
  constructor(onFire, log = () => {}, nextTarget = null) {
    this.onFire = onFire;
    this.log = log;
    this.nextTarget = nextTarget;
    this.timer = null;
    this.target = null;
  }

  start(targetOrTime) {
    this.stop();
    let target;
    if (targetOrTime instanceof Date) target = new Date(targetOrTime.getTime());
    else if (typeof targetOrTime === 'number') target = new Date(targetOrTime);
    else if (isValidTime(targetOrTime)) target = nextDate(targetOrTime);
    else {
      this.log('时间格式无效，定时任务未启动:', targetOrTime);
      return false;
    }
    if (isNaN(target.getTime())) {
      this.log('时间无效，定时任务未启动:', targetOrTime);
      return false;
    }
    const now = new Date();
    if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1);
    this.target = target;
    const delay = target.getTime() - now.getTime();
    this.log(`下次发送时间: ${target.toLocaleString('zh-CN', { hour12: false })}`);
    this.timer = setTimeout(() => {
      this.timer = null;
      Promise.resolve(this.onFire()).finally(() => {
        const next = typeof this.nextTarget === 'function' ? this.nextTarget() : this.target;
        this.start(next);
      });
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
