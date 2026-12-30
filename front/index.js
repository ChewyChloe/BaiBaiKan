// 新網址的入口：把所有請求原樣交給主程式（baibaikan），舊網址照常可用
export default {
  fetch(request, env) {
    return env.MAIN.fetch(request);
  },
};
