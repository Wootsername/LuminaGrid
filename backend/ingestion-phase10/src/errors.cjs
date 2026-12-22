'use strict';
class BootstrapError extends Error {
 constructor(code){super(code);this.code=code;}
}
function reject(code){throw new BootstrapError(code);}
module.exports={BootstrapError,reject};
