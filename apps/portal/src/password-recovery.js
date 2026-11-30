import {api,json} from "./api.js";

export function requestBusinessPasswordReset(email) {
  return api("/api/auth/password/forgot",{...json("POST",{email}),humanSession:true});
}

export function requestMemberPasswordReset(restaurantId,userId) {
  const path=`/api/admin/restaurants/${encodeURIComponent(restaurantId)}/workspace/access-members/${encodeURIComponent(userId)}/password-reset`;
  return api(path,{...json("POST",{}),humanSession:true});
}
